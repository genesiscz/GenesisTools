import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { fetchWithCheckedRedirects } from "@genesiscz/utils/http/checked-response";
import { SafeJSON } from "@genesiscz/utils/json";
import { noteChild } from "@genesiscz/utils/process/child-scope";
import { descendantPids } from "@genesiscz/utils/process/processes";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { atomicWriteIo } from "@genesiscz/utils/storage/atomic-file";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { computeActivity, readActivity } from "./activity";
import { pausedNow, readPaused, setPaused } from "./auto";
import { PLACES_VERSION, saveCandidates } from "./candidates";
import { PERSON } from "./clip-decision";
import { isDiskFull } from "./disk-full";
import { clipsDir } from "./paths";
import { LIVE_PREPARE } from "./prepare/live";
import { fakePosting } from "./publishers/test-posting";
import type { Work } from "./service/areas/job/protocol";
import type { HandlerDeps } from "./service/handlers";
import { JobStore } from "./service/job-store";
import { workLine } from "./service/job-work";
import { JobQueue } from "./service/jobs";
import type { Job } from "./service/protocol";
import { type ClipsService, startClipsService } from "./service/service";
import { quietClock, quietMac } from "./service/test-service";
import { readyMark } from "./stop-mark";
import { goOnWithWork } from "./work-desk";
import { callsHere, workHere } from "./work-here";
import { goesOnAlways, StoppedError, WorkRegister } from "./work-register";

const ROOT = join(import.meta.dir, "../../..");
const home = process.env.GENESIS_TOOLS_HOME ?? "";
let folder = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "clips-work-"));
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
});

afterEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

async function until(what: string, isTrue: () => boolean): Promise<void> {
    const end = Date.now() + 10_000;

    while (!isTrue()) {
        if (Date.now() > end) {
            throw new Error(`It never happened: ${what}`);
        }

        await Bun.sleep(10);
    }
}

/** A renderer that does not hear a friendly stop. Nobody hands it a signal. */
const stubborn = () => runVideoCommand({ command: ["/bin/sh", "-c", "trap '' TERM; sleep 300 & wait"] });

/** A site that never stops to send. It counts what somebody took. */
function endlessSite() {
    let sent = 0;
    const server = Bun.serve({
        port: 0,
        idleTimeout: 0,
        fetch: () =>
            new Response(
                new ReadableStream({
                    async pull(stream) {
                        await Bun.sleep(5);
                        sent += 1;
                        stream.enqueue(new Uint8Array(1024));
                    },
                })
            ),
    });
    const load = async () => {
        const { response } = await fetchWithCheckedRedirects({
            url: `http://127.0.0.1:${server.port}/`,
            validate: () => {},
        });
        await response.arrayBuffer();
    };
    return { load, sent: () => sent, stop: () => server.stop(true) };
}

/** The programs from now on: one of another test in this process may still end meanwhile. */
function newPrograms(): () => number[] {
    const before = new Set(descendantPids(process.pid));
    return () => descendantPids(process.pid).filter((pid) => !before.has(pid));
}

test("Stop all ends a program and a load that nobody gave a signal, and what comes only once goes on", async () => {
    const register = new WorkRegister();
    const site = endlessSite();
    const ended: string[] = [];
    const note = (what: string) => (error: unknown) => {
        ended.push(`${what}: ${error instanceof StoppedError}`);
    };
    let isWritten = () => {};
    const live = register.run({ what: "chat" }, async () => {
        goesOnAlways();
        await new Promise<void>((done) => {
            isWritten = done;
        });
        return "whole";
    });
    const started = newPrograms();
    register.run({ what: "a program" }, stubborn).catch(note("program"));
    register.run({ what: "a load" }, site.load).catch(note("load"));
    await until("both work", () => started().length > 0 && site.sent() > 3);
    // Only what takes longer than a moment is named, so it is asked as of a moment later.
    expect(register.working(Date.now() + 1_600).sort()).toEqual(["a load", "a program", "chat"]);

    register.stopAll();
    expect(register.isStopping()).toBe(true);
    await until("both ended", () => ended.length === 2);
    await until("no program is left", () => started().length === 0);
    expect(ended.sort()).toEqual(["load: true", "program: true"]);
    expect(register.isStopping()).toBe(false);
    const taken = site.sent();
    await Bun.sleep(100);
    expect(site.sent()).toBeLessThanOrEqual(taken + 1);
    isWritten();
    expect(await live).toBe("whole");
    site.stop();
}, 20_000);

test("a program that outlives its work, or that starts too late, ends with Stop all too", async () => {
    const register = new WorkRegister();
    const sleeper = () => {
        const child = Bun.spawn(["/bin/sleep", "300"], { env: process.env, detached: true });
        noteChild(child.pid);
        return child;
    };
    const waiting = await register.run({ what: null }, async () => sleeper());
    let late: ReturnType<typeof sleeper> | undefined;
    const slow = register
        .run({ what: null }, async () => {
            await Bun.sleep(60);
            late = sleeper();
        })
        .catch(() => undefined);
    register.stopAll();
    await slow;
    expect(await late?.exited).not.toBe(0);
    expect(await waiting.exited).not.toBe(0);
}, 10_000);

describe("what a page asks for", () => {
    let service: ClipsService | undefined;
    let client: RpcSocketClient | undefined;

    afterEach(async () => {
        client?.close();
        service?.stop("test");
        await service?.stopped;
    });

    async function serve(deps: Partial<HandlerDeps> = {}, isAgent = false): Promise<RpcSocketClient> {
        const start = await startClipsService({
            dir: join(folder, "svc"),
            idleMs: 0,
            mac: quietMac,
            subscribe: async () => ({ unsubscribe: async () => {} }),
            deps: { clock: quietClock, posting: fakePosting().deps, ...deps },
            callerReads: {
                self: 0,
                behind: () =>
                    isAgent ? { harness: "claude-code", sessionId: null, pid: 1, by: "ancestor" as const } : null,
            },
        });

        if (start.status !== "started") {
            throw new Error("the service did not start");
        }

        service = start.service;
        client = await RpcSocketClient.connect({ socket: service.entry.socket, logScope: "test", label: "clips" });
        return client;
    }

    const URL = "https://www.twitch.tv/videos/1000001";
    const ID = "twitch-1000001";
    const vod = { id: ID, url: URL, site: "twitch" as const, title: "A long night", streamer: null, durationSec: 600 };

    function saveOldMoments(): void {
        mkdirSync(clipsDir("vods", ID), { recursive: true });
        const moment = { id: `${ID}-1`, vodUrl: URL, fromSec: 100, toSec: 130, score: 2, state: "new" as const };
        saveCandidates({
            ...{ version: 1, foundAt: "2026-01-01T00:00:00.000Z", placesVersion: PLACES_VERSION - 1 },
            vod: { ...vod, chat: null },
            candidates: [{ ...moment, reasons: ["loud"] }],
        });
    }

    test("while all work is stopped, a call of an agent loads nothing", async () => {
        const site = endlessSite();
        await setPaused(true);
        const page = await serve(
            {
                readStream: async () => {
                    await site.load().catch((error: Error) => {
                        throw new Error(`movie.mp4 is not a movie ffprobe can read (${error.message})`);
                    });
                    return null;
                },
            },
            true
        );
        saveOldMoments();

        await expect(page.call("recording.stream", { vodId: ID })).rejects.toThrow("The person stopped all work");
        expect(site.sent()).toBe(0);
        site.stop();
    });

    test("a click of his while all work is stopped loads, and the line at the foot says that it runs", async () => {
        const site = endlessSite();
        const page = await serve({
            readStream: async () => {
                await site.load();
                return null;
            },
        });
        saveOldMoments();
        await page.call("queue.pause", { paused: true });
        const asked = page.call("recording.stream", { vodId: ID }).then(
            () => "answered",
            (error: Error) => error.message
        );
        await until("the load runs", () => site.sent() > 0);

        expect(await page.call("work.get", {})).toMatchObject({
            say: "You stopped all work. What you clicked since then still runs: Asks the site where a recording plays.",
        });
        await page.call("queue.pause", { paused: true });
        expect(await asked).toContain("You stopped all work");
        site.stop();
    });

    test("Stop all ends the program and the load of a call, says so, and counts them as work until then", async () => {
        const site = endlessSite();
        const page = await serve({
            readStream: async () => {
                await Promise.race([stubborn(), site.load()]);
                return null;
            },
        });
        saveOldMoments();
        const started = newPrograms();
        const asked = page.call("recording.stream", { vodId: ID }).then(
            () => "answered",
            (error: Error) => error.message
        );
        await until("it loads", () => site.sent() > 3 && started().length > 0);
        await Bun.sleep(1_550);
        expect((await page.call<Work>("work.get", {})).say).toBe("Asks the site where a recording plays…");
        await page.call("queue.pause", { paused: true });
        expect(await asked).toBe("You stopped all work. Press Go on, and this works again.");
        await until("no program is left", () => started().length === 0);
        const taken = site.sent();
        await Bun.sleep(100);
        expect(site.sent()).toBeLessThanOrEqual(taken + 1);
        expect(await page.call<Work>("work.get", {})).toMatchObject({ say: "You stopped all work.", stopping: false });
        site.stop();
    }, 20_000);

    test("what an agent asks for is an agent's, however it asks", async () => {
        await setPaused(true);
        const page = await serve({ prepare: { ...LIVE_PREPARE, requireApp: () => {} } }, true);
        const jobs = service?.jobs;
        const night = { kind: "app", name: "watch alice", session: null } as const;
        const run = { params: { request: { source: "https://kick.com/alice/videos/1", count: 2 } }, by: night };
        const { id } = jobs?.add({ kind: "prepare", label: "Clips of the night", target: {}, ...run }) ?? { id: "" };
        const by = (jobId: string) => jobs?.saved().find(({ job }) => job.id === jobId)?.by;
        await page.call("job.first", { jobId: id });
        expect(by(id)).toMatchObject({ kind: "agent", name: "claude-code" });

        jobs?.cancel(id);
        const again = await page.call<{ job: Job }>("job.again", { jobId: id });
        const opened = await page.call<{ job: Job }>("recording.open", { url: URL });
        const added = await page.call<{ job: Job }>("clip.add", { url: "https://www.twitch.tv/videos/1000002" });
        expect([again, opened, added].map(({ job }) => by(job.id)?.kind)).toEqual(["agent", "agent", "agent"]);
    });

    test("the page of a recording whose moments are old asks for a job, and never loads by itself", async () => {
        await setPaused(true);
        const page = await serve();
        saveOldMoments();
        const jobs = () => service?.jobs.saved().map(({ job, by }) => [job.kind, job.state, by.kind === "app"]);
        // Nothing can be drawn yet, so the page says why it is empty.
        await expect(page.call("recording.activity", { vodId: ID })).rejects.toThrow("because you stopped all work");
        expect(jobs()).toEqual([["recording.open", "queued", false]]);

        const input = {
            vod,
            chat: { missing: "" },
            loudness: { missing: "" },
            subs: { missing: "" },
            clips: { missing: "" },
        };
        const drawn = computeActivity({ ...input, signals: null, candidates: [] });
        const saved = SafeJSON.stringify({ ...drawn, placesVersion: PLACES_VERSION, tasteStamp: "old" });
        await Bun.write(join(clipsDir("vods", ID), "activity.json"), saved);
        expect(readActivity(ID)?.vod.id).toBe(ID);
        // The old curves stand there until the job has made new ones, and one state is asked for once.
        expect(await page.call("recording.activity", { vodId: ID })).toMatchObject({ vod: { id: ID } });
        expect(await page.call("recording.candidates", { vodId: ID })).toMatchObject({ vod: { id: ID } });
        expect(jobs()).toEqual([["recording.open", "queued", false]]);
    });
});

describe("a full disk", () => {
    const { writeSync } = atomicWriteIo;
    const noRoom = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    const fill = () => {
        atomicWriteIo.writeSync = () => {
            throw noRoom();
        };
    };
    const empty = () => {
        atomicWriteIo.writeSync = writeSync;
    };
    afterEach(empty);

    const FULL = "Your disk is full: Clips of alice waits. It goes on by itself when there is room.";
    const newQueue = () => new JobQueue({ store: new JobStore(clipsDir("jobs")), mac: quietMac.read, roomAgainMs: 30 });

    test("a job whose state nobody can write down says what waits, and goes on by itself when there is room", async () => {
        const queue = newQueue();
        let tries = 0;
        queue.handle("clip.scan", z.looseObject({}), async () => {
            tries += 1;

            if (tries === 1) {
                fill();
                throw new Error("Atomic rename failed.", { cause: noRoom() });
            }

            return null;
        });
        queue.open();
        const scan = { kind: "clip.scan", label: "Clips of alice", target: { clipId: "a" }, by: PERSON } as const;
        const { id } = queue.add(scan);
        await until("it waits", () => queue.waitOf(id)?.code === "disk");
        expect(workLine(queue)).toMatchObject({ running: 0, waiting: 1, say: FULL });
        // It is tried again, but nothing starts that could not be written down.
        await Bun.sleep(200);
        expect(tries).toBe(1);
        expect(() => queue.add({ ...scan, target: { clipId: "b" } })).toThrow("ENOSPC");
        empty();
        await until("the end", () => queue.idle());
        expect(tries).toBe(2);
        expect(new JobStore(clipsDir("jobs")).read(id)?.job.state).toBe("done");
        queue.close();
    });

    test("an end that nobody could write down is written when there is room, and the job is not done twice", async () => {
        const queue = newQueue();
        let tries = 0;
        queue.handle("clip.scan", z.looseObject({}), async () => {
            tries += 1;
            fill();
            return null;
        });
        queue.open();
        const { id } = queue.add({ kind: "clip.scan", label: "scan", target: { clipId: "a" }, by: PERSON });
        await until("the end", () => queue.idle());
        const onDisk = () => new JobStore(clipsDir("jobs")).read(id)?.job.state;
        expect(onDisk()).toBe("running");
        empty();
        queue.look();
        await until("the file", () => onDisk() === "done");
        expect(tries).toBe(1);
        queue.close();
    });

    test("Stop all needs no room: it is kept in a byte that was there, and every program reads it", async () => {
        readyMark();
        fill();
        expect(await setPaused(true)).toBe(true);
        expect([await readPaused(), pausedNow()]).toEqual([true, true]);
        expect(await setPaused(false)).toBe(true);
        expect([await readPaused(), pausedNow()]).toEqual([false, false]);
        await setPaused(true);
        empty();
        // The settings know nothing of it yet, and it counts all the same.
        expect(pausedNow()).toBe(true);
        await setPaused(false);
        expect(readFileSync(clipsDir("stopped.json"), "utf8")).toBe("0");
        expect(pausedNow()).toBe(false);
    });
});

test("a command and an agent end within a second after Stop all, and an agent starts nothing until the person goes on", async () => {
    const agent = process.env.CLAUDECODE;
    env.testing.set("CLAUDECODE", "1");

    try {
        const calls = callsHere("clip", { scan: async () => stubborn(), id: "a", list: () => ["a"] });
        const started = newPrograms();
        const scan = calls.scan().catch((error: unknown) => error);
        await until("its program", () => started().length > 0);
        await setPaused(true);
        expect(await scan).toBeInstanceOf(StoppedError);
        await until("its program ended", () => started().length === 0);
        // To read is no work. A program is.
        expect([calls.id, calls.list()]).toEqual(["a", ["a"]]);
        await expect(calls.scan()).rejects.toThrow("Only he can press Go on");
        await expect(workHere("tools clips scan", stubborn)).rejects.toThrow("Only he can press Go on");
        await expect(goOnWithWork()).rejects.toThrow("Go on is the word of the person");
        expect(pausedNow()).toBe(true);
        await setPaused(false);
        await workHere("tools clips scan", () => runVideoCommand({ command: ["/usr/bin/true"] }));
    } finally {
        agent === undefined ? delete process.env.CLAUDECODE : env.testing.set("CLAUDECODE", agent);
    }
}, 20_000);

/** Without comments, so that a word about a fetch is no fetch. */
const codeOf = (path: string) =>
    readFileSync(join(ROOT, path), "utf8")
        .replace(/\/\*[\s\S]*?\*\//gu, "")
        .replace(/^\s*\/\/.*$/gmu, "");

/** From an opening bracket to the one that closes it. */
function callAt(code: string, start: number): string {
    let depth = 0;

    for (let at = code.indexOf("(", start); at < code.length; at += 1) {
        depth += code[at] === "(" ? 1 : code[at] === ")" ? -1 : 0;

        if (depth === 0) {
            return code.slice(start, at + 1);
        }
    }

    return code.slice(start);
}

const isProductCode = (name: string) =>
    /\.tsx?$/u.test(name) && !/\.test\.ts$|(?:^|\/)(?:test|fake)-|__fixtures__/u.test(name);
const filesOf = (dir: string) =>
    readdirSync(join(ROOT, dir), { recursive: true })
        .map((name) => `${dir}/${name}`)
        .filter(isProductCode);

/** The clips, and all that starts a program or loads for them. */
const PLACES = [
    ...["src/clips", "src/video/clips", "src/video/twitch", "src/video/kick", "src/utils/video"].flatMap(filesOf),
    ...["src/utils/recording-editor", "src/video/stream"].flatMap(filesOf),
    ...["src/video/lib/youtube/list.ts", "src/utils/process/bounded-command.ts", "src/utils/cli/tools.ts"],
    ...["src/utils/http/checked-response.ts", "src/utils/http/download-file.ts"],
    ...["src/recorder/lib/library.ts", "src/recorder/lib/still-server.ts"],
];

/** Each of these is outside of the register for a reason. A new one needs a better idea than a line here. */
const OUTSIDE: Record<string, string> = {
    "src/clips/lib/chat-load.ts spawnToolDetached":
        "the chat has a program of its own, and that one looks after Stop all (through-pauses.ts)",
    "src/clips/lib/publishers/plan-task.ts Bun.spawn": "starts tools daemon, by the click of a person",
    "src/clips/lib/publishers/http.ts fetch":
        "a post that the site may have already goes on; it ends with the signal of its job",
    "src/utils/cli/tools.ts Bun.spawn detached": "spawnToolDetached: whoever calls it stands in this list",
    "src/utils/recording-editor/frame-grid.ts spawnSync":
        "reads the head of a file and is over before anybody can press Stop",
};

test("no code of the clips starts a program or a load that Stop all does not reach", () => {
    const loose: string[] = [];
    const used = new Set<string>();
    const report = (path: string, what: string, code: string) => {
        const key = `${path} ${what}`;

        if (key in OUTSIDE) {
            used.add(key);
        } else {
            loose.push(`${key}: ${code.slice(0, 90).replace(/\s+/gu, " ")}`);
        }
    };

    for (const path of PLACES) {
        const code = codeOf(path);

        for (const { index } of code.matchAll(/(?<![.\w"'])fetch\(/gu)) {
            const call = callAt(code, index);
            // A function of that name that somebody hands in, and a page that a browser of ours loads.
            const isOther = /movie-back\.ts$|streamyard\.ts$/u.test(path);

            if (!isOther && !call.includes("loadSignal(")) {
                report(path, "fetch", call);
            }
        }

        for (const { 0: name, index } of code.matchAll(
            /\b(?:Bun\.spawn|(?<![.\w])spawn|spawnSync|execFile|Bun\.spawnSync)\(/gu
        )) {
            const what = name.slice(0, -1);
            const isAsked = code.slice(Math.max(0, index - 900), index).includes("mayStartChild()");
            const isNoted = code.slice(index, index + 900).includes("noteChild(");

            if (what !== "spawn" || /^spawn\((?:binary|appBinary|\s*appBinary)/u.test(code.slice(index, index + 80))) {
                if (!(isAsked && isNoted) && !path.endsWith("still-server.ts")) {
                    const isDetached = code.slice(index, index + 400).includes("DETACHED_ENV");
                    report(path, isDetached ? `${what} detached` : what, code.slice(index));
                }
            }
        }

        if (path.startsWith("src/clips/") && /\bspawnToolDetached\(/u.test(code)) {
            report(path, "spawnToolDetached", code);
        }
    }

    expect(loose).toEqual([]);
    expect([...used].sort()).toEqual(Object.keys(OUTSIDE).sort());
});

test("every door into the clips goes through the register: a job, a call, a command, an agent, and work that nobody waits for", () => {
    const service = codeOf("src/clips/lib/service/service.ts");
    expect(service.match(/table\.call\(/gu)).toHaveLength(1);
    expect(service).toMatch(
        /register\s*\.run\(\{ \.\.\.pageWork\([^)]*\), mayStart \}, \(signal\) =>\s*table\.call\(/u
    );
    expect(codeOf("src/clips/lib/service/jobs.ts")).toMatch(/this\.register\.run\([\s\S]{0,400}this\.work\(live\)/u);
    expect(codeOf("src/clips/index.ts")).toContain("workHere(");
    expect(codeOf("src/clips/mcp/genesis-tools.ts")).not.toContain("area.calls(");
    expect(codeOf("src/clips/lib/agent/api.ts").match(/area\.calls\(/gu)).toHaveLength(1);
    expect(codeOf("src/clips/lib/agent/handle.ts").match(/return callsHere\(/gu)).toHaveLength(2);

    // Nobody in the service may say that a person asked: only the process behind the call tells (service.ts).
    const guessed = filesOf("src/clips/lib/service").filter((path) => /kind: "person"|\bPERSON\b/u.test(codeOf(path)));
    expect(guessed).toEqual(["src/clips/lib/service/confirmed.ts"]);

    // A promise that nobody waits for outlives its call, so it has to be work of its own.
    const forgotten = filesOf("src/clips/lib/service").flatMap((path) =>
        [...codeOf(path).matchAll(/^\s*void ([\w.]+)\(/gmu)].map(([, call]) => `${path.split("/").at(-1)} ${call}`)
    );
    expect(forgotten.sort()).toEqual([
        // Each of the first two works in register.beside.
        "card-filler.ts this.fill",
        "handlers.ts lookNow",
        "jobs.ts this.run",
        "jobs.ts withoutScope",
        "service.ts outside.stop",
        "studio-handlers.ts stopOrder",
    ]);
});

test("a full disk is known by the words of the system, of ffmpeg and of the app", () => {
    const said = [
        new Error("Atomic rename failed.", { cause: new Error("ENOSPC: no space left on device, rename") }),
        new Error("av_interleaved_write_frame(): No space left on device"),
        "The file couldn’t be saved because there isn’t enough space.",
    ];
    expect(said.map(isDiskFull)).toEqual([true, true, true]);
    expect(isDiskFull(new Error("The clip is too long"))).toBe(false);
});
