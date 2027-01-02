import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { endPrograms, noteChild } from "@genesiscz/utils/process/child-scope";
import { descendantPids, readProcess } from "@genesiscz/utils/process/processes";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { wholeProject } from "@genesiscz/utils/recording-editor/project";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { testChildEnv } from "@genesiscz/utils/test/child-env";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { setPaused } from "../auto";
import { changeClip, readClip, saveClip } from "../clip";
import type { ClipCard } from "../clip-card";
import { movieOf } from "../clip-context";
import { clipDir, clipsDir } from "../paths";
import { draftRows } from "../prepare/rows";
import { isRendered, renderPreview } from "../preview";
import { savePost } from "../publishers/post-record";
import { changeStreamerMemory } from "../streamer-memory";
import type { OrderDoor } from "../studio/needs";
import { setScript } from "../studio/script";
import { newVideo } from "../studio/store";
import { fakeDoor, sentence } from "../studio/test-video";
import { throughPauses } from "../through-pauses";
import { CardFiller } from "./card-filler";
import { changeOfPath } from "./folder-watch";
import { exportAfterKeep } from "./job-rules";
import { ASK_AGAIN, isOpen, JobStore, type SavedJob, type JobRequest as SavedRequest } from "./job-store";
import { workLine, workRows } from "./job-work";
import { JobQueue } from "./jobs";
import { pageWork } from "./page-work";
import type { Job } from "./protocol";
import type { MacNow } from "./queue-rules";
import { clipsServiceDir } from "./service";
import { studioHandlers } from "./studio-handlers";
import { callsPath, quietMac } from "./test-service";

const home = process.env.GENESIS_TOOLS_HOME ?? "";
let folder = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "clips-jobs-"));
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
});

afterEach(async () => {
    for (const service of services.splice(0)) {
        service.kill("SIGKILL");
        await service.exited;
    }

    endPrograms(
        existsSync(clipsDir("jobs"))
            ? newStore()
                  .list()
                  .flatMap((saved) => saved.children)
            : []
    );
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

/** Waits for something that another program or a later turn of this one does. */
async function until(what: string, isTrue: () => boolean | Promise<boolean>, mostMs = 15_000): Promise<void> {
    const end = Date.now() + mostMs;

    while (!(await isTrue())) {
        if (Date.now() > end) {
            throw new Error(`It never happened: ${what}`);
        }

        await Bun.sleep(10);
    }
}

const app = { kind: "app", name: "prepare", session: null } as const;
const person = { kind: "person", name: null, session: null } as const;
const newStore = () => new JobStore(clipsDir("jobs"));

function queueWith(change: Partial<MacNow> = {}) {
    const heard: string[] = [];
    const facts = { ...change };
    const queue = new JobQueue({
        store: newStore(),
        mac: async () => ({ ...(await quietMac.read()), ...facts }),
        onChange: (job: Job) => heard.push(`${job.kind} ${job.state}`),
    });
    return { queue, heard, facts };
}

/** A killed program that nobody has collected yet still stands in the table, as on Linux, and lives no more. */
const lives = (pid: number) => readProcess(pid)?.zombie === false;

const untilStopped = (signal: AbortSignal) =>
    new Promise<never>((_done, stop) => signal.addEventListener("abort", () => stop(signal.reason), { once: true }));

describe("whose turn it is", () => {
    test("a job that nobody waits for makes room for a person, twice, and never for the app's own work", async () => {
        const { queue } = queueWith();
        const order: string[] = [];
        let tries = 0;
        queue.handle("captions.pictures", z.object({}), async (_params, { signal }) => {
            tries += 1;
            order.push(`pictures ${tries}`);
            await Promise.race([untilStopped(signal), Bun.sleep(tries === 3 ? 60 : 5000)]);
            return null;
        });
        queue.handle("clip.scan", z.object({ n: z.string() }), async ({ n }) => {
            order.push(n);
            return null;
        });
        queue.open();
        queue.add({ kind: "captions.pictures", label: "Pictures", target: {}, by: app });
        await until("the pictures begin", () => tries === 1);

        queue.add({ kind: "clip.scan", label: "scan", target: { clipId: "x" }, params: { n: "app" }, by: app });
        await Bun.sleep(40);
        expect(order).toEqual(["pictures 1"]);

        for (const n of ["one", "two", "three"]) {
            queue.add({ kind: "clip.scan", label: "scan", target: { clipId: n }, params: { n }, by: person });
            await until(n, () => order.includes(n));
        }

        await until("all of it", () => queue.idle());
        // The third person waits, or the pictures would never be made.
        expect(order).toEqual(["pictures 1", "one", "app", "pictures 2", "two", "pictures 3", "three"]);
        queue.close();
    });

    test("what waits says why, the hours of the night hold only the app's own work, and Stop all holds everything", async () => {
        const { queue, facts } = queueWith({ isQuiet: false });
        const done: string[] = [];
        queue.handle("clip.scan", z.object({ n: z.string() }), async ({ n }) => {
            done.push(n);
            return null;
        });
        queue.open();
        const own = queue.add({
            kind: "clip.scan",
            label: "a",
            target: { clipId: "a" },
            params: { n: "app" },
            by: app,
        });
        queue.add({ kind: "clip.scan", label: "b", target: { clipId: "b" }, params: { n: "his" }, by: person });
        await until("his job", () => done.includes("his"));
        await until("the wait", () => queue.waitOf(own.id)?.code === "hours");
        // His click makes the job his, and no night holds it any more.
        queue.first(own.id, person);
        await until("the app's job", () => done.includes("app"));

        facts.paused = true;
        const held = queue.add({
            kind: "clip.scan",
            label: "c",
            target: { clipId: "c" },
            params: { n: "c" },
            by: person,
        });
        await until("the stop", () => queue.waitOf(held.id)?.code === "paused");
        facts.paused = false;
        queue.look();
        await until("he goes on", () => done.includes("c"));
        queue.close();
    });

    test("a run is one job, and a preview runs between two of its steps", async () => {
        const { queue } = queueWith();
        const order: string[] = [];
        queue.handle("prepare", z.object({}), async ({ ...rest }, { id }) => {
            expect(rest).toEqual({});

            for (const at of [1, 2, 3]) {
                await queue.turn(
                    id,
                    { lane: "heavy", step: { at, of: 3, text: `step ${at}` }, target: {} },
                    async () => {
                        order.push(`step ${at}`);

                        if (at === 1) {
                            const params = { n: "preview" };
                            queue.add({
                                kind: "clip.preview",
                                label: "p",
                                target: { clipId: "a" },
                                by: person,
                                params,
                                first: true,
                            });
                        }

                        await Bun.sleep(5);
                    }
                );
            }

            return null;
        });
        queue.handle("clip.preview", z.object({ n: z.string() }), async ({ n }) => {
            order.push(n);
            return null;
        });
        queue.open();
        queue.add({ kind: "prepare", label: "Clips", target: { url: "x" }, by: app });
        await until("the run", () => queue.idle());
        expect(order).toEqual(["step 1", "preview", "step 2", "step 3"]);
        queue.close();
    });
});

test("the export after Keep starts late, each touch of the clip moves it, and a click makes it his", async () => {
    const { queue } = queueWith();
    const made: string[] = [];
    queue.handle("clip.export", z.looseObject({ clipId: z.string() }), async ({ clipId }) => {
        made.push(clipId);
        return null;
    });
    queue.open();
    const { id } = queue.add(exportAfterKeep("a", person, Date.now()));
    await until("it waits", () => queue.waitOf(id)?.code === "time");
    const later = new Date(Date.now() + 600_000);
    queue.putOffExport("b", new Date(0));
    queue.putOffExport("a", later);
    expect(queue.saved()[0]?.notBefore).toBe(later.toISOString());
    expect(made).toEqual([]);

    const target = { clipId: "a" };
    const click = queue.add({ kind: "clip.export", label: "Export", target, params: target, by: person });
    expect(click.id).toBe(id);
    await until("it is made", () => queue.idle());
    expect(made).toEqual(["a"]);
    queue.close();
});

describe("Stop all", () => {
    /** A program that ignores a friendly stop and has a child of its own, as a renderer with its ffmpeg. */
    function stubborn(): Promise<number> {
        const child = Bun.spawn(["/bin/sh", "-c", "trap '' TERM; sleep 300 & sleep 300; wait"], {
            env: process.env,
            detached: true,
        });
        noteChild(child.pid);
        return child.exited;
    }

    test("Stop all ends every program but the post's, and Go on takes each job up once", async () => {
        const { queue, facts } = queueWith();
        const began: string[] = [];
        let isPosted = () => {};
        const posted = new Promise<void>((done) => {
            isPosted = done;
        });
        let postPid = 0;
        /** The first try hangs until it is stopped; the next one ends at once. */
        const once = async (name: string, hang: () => Promise<unknown>) => {
            began.push(name);

            if (began.filter((item) => item === name).length === 1) {
                await hang();
                throw new Error("it was ended");
            }

            return null;
        };
        queue.handle("clip.cut", z.looseObject({}), () => once("load", stubborn));
        queue.handle("clip.scan", z.looseObject({}), () => once("scan", stubborn));
        queue.handle("clip.export", z.looseObject({}), async () => {
            began.push("export");
            return null;
        });
        queue.handle("studio.part", z.looseObject({}), (_params, { signal }) =>
            once("order", () => untilStopped(signal))
        );
        queue.open();
        const add = (kind: Job["kind"], more = {}) =>
            queue.add({ kind, label: kind, target: { clipId: kind }, by: person, ...more });
        add("clip.cut");
        add("clip.scan");
        await until("the scan", () => began.includes("scan"));
        add("clip.export");
        add("studio.part", { params: { beside: true, costs: true } });
        // Its last request went out, so TikTok may have it. Before that "Stop all" ends a post as every other job.
        const post = {
            version: 1,
            clipId: "a",
            channelId: "mixed-one",
            platform: "tiktok",
            publisher: "tiktok",
        } as const;
        const text = { message: null, url: null, afterwards: [], movie: "a.mp4", caption: "", fingerprint: "a" };
        const at = new Date().toISOString();
        savePost({ ...post, ...text, state: "uploading", reach: "maybe", remote: null, startedAt: at, updatedAt: at });
        add("post.start", {
            target: { clipId: "a", url: "tiktok" },
            run: async ({ signal }: { signal: AbortSignal }) => {
                began.push("post");
                const child = Bun.spawn(["/bin/sleep", "300"], { env: process.env });
                postPid = child.pid;
                noteChild(child.pid);
                await posted;
                child.kill("SIGKILL");
                await child.exited;
                signal.throwIfAborted();
                return null;
            },
        });
        await until("all began", () => ["load", "scan", "order", "post"].every((name) => began.includes(name)));
        await until("their programs", () => descendantPids(process.pid).length >= 7);
        // Read before the stop: a program whose shell ended first is no descendant any more, and may still run.
        const started = descendantPids(process.pid);

        facts.paused = true;
        queue.stopAll();
        queue.look();
        expect(workLine(queue)).toMatchObject({ say: "Stopping…", stopping: true, paused: true });
        const left = () => started.filter(lives);
        // Only the one program of the post is left. WorkRegister ends the others after one second.
        await until("only the post's program", () => left().join() === String(postPid), 10_000);
        await until("the stopped jobs", () => !workLine(queue).stopping, 10_000);
        const line = workLine(queue);
        expect(line).toMatchObject({ stopping: false, running: 1, waiting: 4 });
        expect(line.say).toBe("You stopped all work. A post is on its way to TikTok and cannot be stopped.");
        const rows = new Map(workRows(queue).map((row) => [row.job.kind, row]));
        expect(rows.get("post.start")?.job.message).toBe("This one is on its way to TikTok and cannot be stopped.");

        for (const kind of ["clip.cut", "clip.scan", "studio.part"] as const) {
            expect(rows.get(kind)?.job.state).toBe("queued");
            expect(rows.get(kind)?.waits?.say).toBe("You stopped it. It goes on from here when you press Go on.");
        }

        expect(rows.get("clip.export")?.waits?.say).toContain("It starts when you press Go on");
        isPosted();
        await until("the post", () =>
            queue.list().some(({ kind, state }) => kind === "post.start" && state === "done")
        );

        facts.paused = false;
        queue.look();
        await until("all of it", () => queue.idle());
        expect(queue.list().map(({ state }) => state)).toEqual(["done", "done", "done", "done", "done"]);
        expect([...began].sort()).toEqual(["export", "load", "load", "order", "order", "post", "scan", "scan"].sort());
        queue.close();
    }, 20_000);

    test("what is asked for while all work is stopped says so in every list, and the window hears it", async () => {
        const said: Array<string | null> = [];
        const queue = new JobQueue({
            store: newStore(),
            mac: async () => ({ ...(await quietMac.read()), paused: true }),
            onChange: ({ message }) => said.push(message),
        });
        queue.handle("clip.cut", z.looseObject({}), async () => null);
        queue.open();
        const target = { vodId: "kick-1" };
        const { id } = queue.add({ kind: "clip.cut", label: "Loading the moment", target, by: person });
        await until("the reason", () => said.some((message) => message?.includes("because you stopped all work")));
        expect(queue.list()).toMatchObject([
            { id, state: "queued", message: "It waits, because you stopped all work. It starts when you press Go on." },
        ]);
        expect(workLine(queue)).toMatchObject({ waiting: 1, paused: true });
        const told = said.length;
        queue.look();
        await Bun.sleep(20);
        expect(said).toHaveLength(told);
        queue.close();
    });

    test("a page that asks before the first look of a service gets its answer, when all work was stopped long before", async () => {
        const first = Promise.withResolvers<void>();
        const queue = new JobQueue({
            store: newStore(),
            mac: async () => {
                await first.promise;
                return { ...(await quietMac.read()), paused: true };
            },
        });
        queue.open();
        queue.look();
        const asked = queue.register.run(
            pageWork("recording.activity", new AbortController().signal),
            async (signal) => {
                first.resolve();
                await until("the first look", () => workLine(queue).paused);
                await Bun.sleep(20);
                signal.throwIfAborted();
                return "answered";
            }
        );
        expect(await asked).toBe("answered");
        queue.close();
    });

    test("a program of a job that waits again is ended by the next service, and one with its number is not", async () => {
        const child = Bun.spawn(["/bin/sleep", "300"], { env: process.env });
        const other = Bun.spawn(["/bin/sleep", "300"], { env: process.env });
        const store = newStore();
        const { job } = store.add({ kind: "clip.scan", key: "a", label: "scan", target: {}, params: {}, by: person });
        store.claim(job.id);
        store.addChild(job.id, child.pid);
        // The service was ended in the middle of its own stop: the job waits already, and its program went on.
        store.change(job.id, ({ job: now, children }) => ({
            job: { ...now, state: "queued" },
            runner: { pid: 999_999, command: "clips serve", startedAt: 1, writtenAt: 1 },
            children: [...children, { pid: other.pid, command: "/bin/sleep 300", startedAt: 1, writtenAt: 1 }],
        }));
        const { queue } = queueWith({ paused: true });
        queue.open();
        expect(await child.exited).not.toBe(0);
        expect(other.exitCode).toBeNull();
        other.kill();
        await other.exited;
        queue.close();
    });

    test("the real service: a run and an export end, the half movie goes, and both go on from there", async () => {
        const { child, client } = await startService(150);
        const stopAll = () => client.call<{ say: string }>("queue.pause", { paused: true });
        // Only a person may call Go on, and a test is none. The service hears of the changed file.
        const goOn = () => setPaused(false);
        await client.call("prepare.start", { source: "streamer-a", count: 2 });
        await until("the second clip", () => calls().includes("begins scan v-2"));
        expect((await stopAll()).say).toBe("Stopping…");
        await until("it stopped", () => jobsNow().every(({ job }) => job.state === "queued"));
        const before = calls().length;
        await Bun.sleep(400);
        expect(calls()).toHaveLength(before);
        const { runs } = await client.call<{ runs: Array<{ message: string }> }>("prepare.status", {});
        expect(runs[0]?.message).toBe("You stopped it. It goes on from here when you press Go on.");

        await goOn();
        await until("both clips", () => !jobsNow().some(isOpen));
        const done = calls().filter((line) => !line.startsWith("begins") && !line.startsWith("head"));
        expect(new Set(done).size).toBe(done.length);

        await client.call("clip.export", { clipId: "v-1" });
        await until("the renderer", () => calls().some((line) => line.startsWith("renderer")));
        await stopAll();
        await until("the renderer is ended", () => !descendantPids(child.pid).some(lives), 10_000);
        // The service removes it after it heard of the end, which is a moment later.
        await until("the half movie is gone", () => readdirSync(join(clipDir("v-1"), "exports")).length === 0);
        writeFileSync(clipsDir("finish"), "");
        await goOn();
        await until("the export", () => !jobsNow().some(isOpen));
        expect(readdirSync(join(clipDir("v-1"), "exports"))).toEqual(["v-1.mp4"]);
    }, 40_000);

    test("a chat that loads in a program of its own ends and begins again, but not one of a stream that runs", async () => {
        const { signal } = new AbortController();
        let rounds = 0;
        const load = (round: AbortSignal) => {
            rounds += 1;
            return rounds === 1 ? untilStopped(round) : Promise.resolve("loaded");
        };
        const loading = throughPauses(load, { signal, lookMs: 10 });
        await setPaused(true);
        await Bun.sleep(80);
        expect(rounds).toBe(1);
        await setPaused(false);
        expect(await loading).toBe("loaded");
        expect(rounds).toBe(2);

        const live = throughPauses(() => Bun.sleep(80).then(() => "whole"), {
            signal,
            lookMs: 10,
            mayStop: () => false,
        });
        await setPaused(true);
        expect(await live).toBe("whole");
    });
});

describe("a click counts once", () => {
    const request = (kind: Job["kind"], params: Record<string, unknown>): SavedRequest => ({
        ...{ kind, key: `${kind} a`, label: kind, target: { clipId: "a" }, params, by: person },
    });

    test("a file in jobs/ never posts and never transcribes, also after a restart; only the clock's own job goes on", async () => {
        const sent: string[] = [];
        const store = newStore();
        // As a killed service leaves them: one waits, one was running.
        store.add(request("post.start", { clipId: "a", platform: "tiktok", caption: "x", confirmed: true }));
        const running = store.add(request("clip.transcribe", { clipId: "a" }));
        store.change(running.job.id, ({ job }) => ({ job: { ...job, state: "running" }, runner: null }));
        const words = store.add(request("prepare", { words: "kick-1" }));
        store.add(request("post.due", { clipId: "a", platform: "tiktok" }));
        const wish = store.add({
            ...request("post.due", { clipId: "a", platform: "x", caption: "mine" }),
            key: "other",
        });

        const { queue } = queueWith();

        for (const kind of ["post.start", "clip.transcribe", "prepare", "post.due"] as const) {
            queue.handle(kind, z.looseObject({}), async () => {
                sent.push(kind);
                return null;
            });
        }

        queue.open();
        await until("everything ended", () => queue.idle());
        const ended = Object.fromEntries(
            queue.saved().map(({ job }) => [job.kind + (job.id === wish.job.id ? " with a text" : ""), job])
        );
        expect(sent).toEqual(["post.due"]);

        for (const kind of ["post.start", "clip.transcribe", "prepare", "post.due with a text"]) {
            expect(ended[kind]).toMatchObject({ state: "failed", message: ASK_AGAIN });
        }

        expect(queue.again(words.job.id, person)).toBeUndefined();
        queue.close();
    });

    test("what costs something and what replaces his own edit need a new click; the rest of a video goes on", async () => {
        const store = newStore();
        const part = { videoId: "cloud", scene: "s1", part: "voice", until: "draft", beside: false };

        for (const [kind, params] of [
            ["studio.part", { ...part, costs: true }],
            ["studio.part", { ...part, costs: false }],
            ["studio.build", { videoId: "cloud", confirmed: true }],
            ["studio.build", { videoId: "cloud", confirmed: false }],
        ] as const) {
            store.add({ ...request(kind, params), key: SafeJSON.stringify(params) });
        }

        const { queue } = queueWith();
        const made: unknown[] = [];

        for (const kind of ["studio.part", "studio.build"] as const) {
            queue.handle(kind, z.looseObject({}), async ({ costs, confirmed }) => {
                made.push(costs ?? confirmed);
                return null;
            });
        }

        queue.open();
        await until("everything ended", () => queue.idle());
        expect(made).toEqual([false, false]);
        expect(queue.list().filter(({ message }) => message === ASK_AGAIN)).toHaveLength(2);
        queue.close();
    });

    test("a click that comes in runs, although a file with the same name lies there", async () => {
        const store = newStore();
        store.add({ ...request("post.start", { caption: "forged" }), key: "post.start a  tiktok" });
        const { queue } = queueWith();
        let sent = 0;
        queue.open();
        queue.add({
            kind: "post.start",
            label: "Post",
            target: { clipId: "a", url: "tiktok" },
            by: person,
            run: async () => {
                sent += 1;
                return null;
            },
        });
        await until("the post", () => queue.idle());
        expect(sent).toBe(1);
        // What he clicked is in this process only: the text of a post stands in no job file.
        expect(
            readdirSync(clipsDir("jobs")).some((name) =>
                readFileSync(join(clipsDir("jobs"), name), "utf8").includes('caption": "mine')
            )
        ).toBe(false);
        queue.close();
    });
});

describe("the parts of a video", () => {
    const context = { by: () => person, signal: new AbortController().signal };
    const part = { videoId: "cloud", scene: "s1", part: "voice" };

    async function studio(change: Partial<OrderDoor> = {}) {
        const { queue } = queueWith();
        const door = { ...fakeDoor(join(folder, "made")), ...change };
        const loadPage = () => Promise.reject(new Error("no page"));
        const deps = {
            openDoor: async () => door,
            loadPage,
            download: () => undefined,
        };
        const handlers = studioHandlers({ jobs: queue, changed: () => undefined, deps });
        return { queue, door, handlers };
    }

    async function writeVideo() {
        const { id, revision } = await newVideo({ series: "science", question: "Why?", id: "cloud" });
        const { verdict: _verdict, ...scene } = sentence("s1", "One cloud.");
        await setScript({ videoId: id, revision, change: { scenes: [scene] } });
    }

    test("a file that calls a part free makes nothing when the part costs something", async () => {
        await writeVideo();
        const params = { ...part, until: "voice", costs: false, beside: false };
        newStore().add({ kind: "studio.part", key: "a", label: "Voice", target: {}, params, by: person });
        const { queue, door } = await studio({ costsOf: () => "money" });
        queue.open();
        await until("it ended", () => queue.idle());
        expect(queue.list()[0]).toMatchObject({ state: "failed", message: expect.stringContaining("say yes") });
        expect(door.asked).toEqual([]);
    });

    test("a stop in the middle of another take makes that take, and not one more", async () => {
        await writeVideo();
        const takes: Array<number | undefined> = [];
        const first = await studio({
            make: ({ take }, signal) => {
                takes.push(take);
                return untilStopped(signal);
            },
        });
        first.queue.open();
        await first.handlers["studio.again"](part, context);
        await until("it begins", () => takes.length === 1);
        first.queue.close();

        const { queue, door } = await studio();
        queue.open();
        await until("it ended", () => queue.idle());
        expect(queue.list()).toMatchObject([{ kind: "studio.part", state: "done" }]);
        expect(door.asked.map(({ take }) => take)).toEqual(takes);
        queue.close();
    });
});

const services: Bun.Subprocess[] = [];

/** Starts the real service with invented work in a process of its own. */
async function startService(stepMs: number) {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "test-service.ts"), String(stepMs)], {
        cwd: join(import.meta.dir, "../../../.."),
        env: testChildEnv({ GENESIS_TOOLS_HOME: join(folder, "home") }),
        stdout: "pipe",
        stderr: "ignore",
    });
    services.push(child);
    const reader = child.stdout.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe("started\n");
    const socket = join(clipsServiceDir(), "service.sock");
    const client = await RpcSocketClient.connect({ socket, logScope: "clips-test", label: "clips service" });
    return { child, client };
}

const calls = () => (existsSync(callsPath()) ? readFileSync(callsPath(), "utf8").trim().split("\n") : []);
const jobsNow = (): SavedJob[] => newStore().list();

describe("the service is killed", () => {
    for (const how of ["SIGKILL", "SIGTERM"] as const) {
        test(`in a run of clips (${how}), and the next one makes every clip ready`, async () => {
            const first = await startService(60);
            await first.client.call("prepare.start", { source: "streamer-a", count: 3 });
            await until("the second scan", () => calls().includes("begins scan v-2"));
            first.child.kill(how);
            await first.child.exited;
            expect(draftRows().filter((row) => row.ready)).toHaveLength(0);
            const [left] = jobsNow();
            expect(left).toMatchObject({
                stops: 0,
                job: { kind: "prepare", state: how === "SIGKILL" ? "running" : "queued" },
            });

            const second = await startService(5);
            await until("the run", () => !jobsNow().some(isOpen));
            expect(jobsNow().map(({ job }) => [job.kind, job.state])).toEqual([["prepare", "done"]]);
            expect(draftRows().map((row) => [row.clipId, row.ready])).toEqual([
                ["v-1", true],
                ["v-2", true],
                ["v-3", true],
            ]);
            const done = calls().filter((line) => !line.startsWith("begins"));
            // Nothing that was finished is done twice.
            expect(new Set(done).size).toBe(done.length);
            expect(done.filter((line) => line.startsWith("cut"))).toHaveLength(3);
            second.child.kill("SIGTERM");
            await second.child.exited;
        }, 40_000);
    }

    test("in an export: the hung renderer ends, the half movie goes, and the export is made", async () => {
        const first = await startService(5);
        await first.client.call("prepare.start", { source: "streamer-a", count: 1 });
        await until("a clip", () => !jobsNow().some(isOpen) && draftRows()[0]?.ready === true);
        await first.client.call("clip.export", { clipId: "v-1" });
        await until("the renderer", () => calls().some((line) => line.startsWith("renderer")));
        const pid = Number(
            calls()
                .find((line) => line.startsWith("renderer"))
                ?.split(" ")[1]
        );
        const exports = join(clipDir("v-1"), "exports");
        await until("its number is noted", () =>
            jobsNow().some((saved) => saved.children.some((child) => child.pid === pid))
        );
        first.child.kill("SIGKILL");
        await first.child.exited;
        expect(isProcessAlive(pid)).toBe(true);
        expect(readdirSync(exports)).toEqual([expect.stringMatching(/^\.v-1\.part-[0-9a-f]{8}\.mp4$/u)]);

        mkdirSync(clipsDir(), { recursive: true });
        writeFileSync(clipsDir("finish"), "");
        const second = await startService(5);
        await until("the export", () => existsSync(join(exports, "v-1.mp4")));
        await until("its end", () => !jobsNow().some(isOpen));
        expect(isProcessAlive(pid)).toBe(false);
        expect(readdirSync(exports)).toEqual(["v-1.mp4"]);
        expect(readFileSync(join(exports, "v-1.mp4"), "utf8")).toBe("a whole movie");
        expect(jobsNow().find(({ job }) => job.kind === "clip.export")).toMatchObject({
            stops: 1,
            job: { state: "done" },
        });
        second.child.kill("SIGTERM");
        await second.child.exited;
    }, 40_000);

    test("twice in the same step: the job says so and does not start a third time", async () => {
        const store = newStore();
        const { job } = store.add({ kind: "clip.scan", key: "a", label: "scan", target: {}, params: {}, by: person });

        for (const expected of ["queued", "failed"] as const) {
            store.change(job.id, (saved) => ({ job: { ...saved.job, state: "running" }, runner: null }));
            store.recover(() => "again");
            expect(store.read(job.id)?.job.state).toBe(expected);
        }

        expect(store.read(job.id)?.job.message).toContain("two times in the same step");
    });
});

test("a job that another program adds starts without a call, and each file tells a window what it changes", async () => {
    const { client } = await startService(5);
    const heard: string[] = [];
    client.onNotification(({ method, params }) => {
        const { what, id } = z.object({ what: z.string(), id: z.string().nullable() }).parse(params);
        heard.push(`${method} ${what} ${id}`);
    });
    await client.call("subscribe", { events: ["changed"] });
    // As the clock adds it: a file in jobs/ and nothing else.
    const params = { request: { source: "streamer-a", count: 1, waitsForChat: true } };
    newStore().add({ kind: "prepare", key: "prepare x", label: "Clips", target: {}, params, by: app });
    await until("the clip", () => !jobsNow().some(isOpen));
    expect(draftRows().map((row) => row.ready)).toEqual([true]);
    changeStreamerMemory("alice", () => ({ captionY: 0.5 }));
    changeClip("v-1", () => ({ title: "Another one" }));
    await until("both are heard", () => heard.includes("changed streamer alice") && heard.includes("changed clip v-1"));
    expect(changeOfPath("clips/v-1/movie.mp4.levels.json")).toBeUndefined();
    expect(changeOfPath("vods/kick-1/near/1-2.json")).toBeUndefined();
    expect(changeOfPath("clips/v-1/posts/x.json")).toEqual({ what: "post", id: "v-1" });
}, 40_000);

test("old clips get the hill of their sound behind the first list, once, and a clip that cannot be heard stops nobody", async () => {
    const heard: string[] = [];
    let told = 0;
    const cards = ["a", "b", "c"].map((clipId) => ({
        clipId,
        ...{ sound: null, cover: null },
        gone: clipId === "c" ? "It is gone" : null,
    }));

    for (const id of ["a", "b", "c"]) {
        mkdirSync(clipDir(id), { recursive: true });
        saveClip({
            ...{ version: 1, id, title: id, streamer: null, language: null, movie: join(clipDir(id), "movie.mp4") },
            ...{ durationSec: 30, candidateId: null, createdAt: new Date().toISOString() },
            source: { site: "file", url: null, fromSec: 0, toSec: 30, chat: null },
        });
    }

    const filler = new CardFiller(
        () => {
            told += 1;
        },
        {
            lacks: ({ sound }) => sound === null,
            make: async (movie) => {
                heard.push(movie);

                if (movie.includes("/a/")) {
                    throw new Error("no sound");
                }

                return true;
            },
        }
    );
    filler.see(cards);
    filler.see(cards);
    await until("it is told", () => told === 1);
    filler.see(cards);
    await Bun.sleep(5);
    expect(heard).toEqual([join(clipDir("a"), "movie.mp4"), join(clipDir("b"), "movie.mp4")]);
    expect(told).toBe(1);
});

test("a stopped run is not being made, and a clip whose movie is gone stays and says so", async () => {
    const { client } = await startService(80);
    const cards = async () => {
        const { clips } = await client.call<{ clips: ClipCard[] }>("clip.list", {});
        return new Map(clips.map((card) => [card.clipId, card]));
    };
    const { run } = await client.call<{ run: { jobId?: string } }>("prepare.start", { source: "streamer-a", count: 3 });
    await until("the second scan", () => calls().includes("begins scan v-2"));
    const now = await cards();
    expect(now.get("v-1")).toMatchObject({ ready: false, step: "It waits for its turn." });
    expect(now.get("v-2")?.step).not.toContain("stopped");

    const asksNow = async () => (await client.call<{ asks: Array<{ key: string }> }>("work.list", {})).asks;
    // The number of clips without words still grows, so nobody is asked yet.
    expect(await asksNow()).toEqual([]);
    await client.call("job.cancel", { jobId: jobsNow()[0]?.job.id ?? run.jobId });
    await until("it ended", () => !jobsNow().some(isOpen));
    const stopped = await cards();
    expect(stopped.get("v-1")?.step).toBe("It was stopped before it got its effects.");
    expect(stopped.get("v-2")?.step).toStartWith("It was stopped before");
    expect((await asksNow()).map(({ key }) => key)).toEqual(["words:kick-1"]);

    rmSync(readClip("v-1").movie);
    expect((await cards()).get("v-1")).toMatchObject({
        ...{ ready: false, step: null, title: "Night" },
        gone: "The movie of this clip was moved or deleted.",
        missing: { state: "movie-gone", path: readClip("v-1").movie },
    });
    // Which file it is says a person, because it can go out to the world.
    await expect(client.call("clip.movie.find", { clipId: "v-1", path: "/invented.mp4" })).rejects.toThrow("a person");
    expect(() => movieOf("v-1")).toThrow("was moved or deleted");
    await expect(client.call("clip.get", { clipId: "v-1" })).rejects.toThrow("was moved or deleted");
    await client.call("prepare.start", { source: "streamer-a", count: 3 });
    await until("the run", () => !jobsNow().some(isOpen));
    expect(calls().filter((line) => line === "begins cut v-1")).toHaveLength(1);
    expect(draftRows().map((row) => [row.clipId, row.ready])).toEqual([
        ["v-1", false],
        ["v-2", true],
        ["v-3", true],
    ]);
    expect(draftRows()[0]?.notes[0]).toContain("was moved or deleted");
    const { clip } = await client.call<{ clip: ClipCard }>("clip.decide", { clipId: "v-1", is: "dropped" });
    expect(clip.stage).toBe("dropped");
}, 40_000);

test.skipIf(!Bun.which("ffmpeg"))(
    "a movie that a person drops into the window becomes a kept clip with every step, and only once",
    async () => {
        const movie = join(folder, "Holiday 2026.mp4");
        const source = "color=gray:s=64x36:r=10:d=2";
        await runVideoCommand({
            command: ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", source, "-c:v", "libx264", movie],
            signal: new AbortController().signal,
        });
        const text = join(folder, "notes.mp4");
        writeFileSync(text, "no movie at all");
        const { client } = await startService(5);
        const add = async (asked: object) => {
            const { job } = await client.call<{ job: Job }>("clip.add", asked);
            await until("everything ended", () => !jobsNow().some(isOpen));
            return jobsNow().find((saved) => saved.job.id === job.id)?.job;
        };
        const added = await add({ path: movie, streamer: "alice" });
        const id = added?.result?.clipId ?? "";
        expect(added).toMatchObject({ kind: "clip.add", state: "done", label: "Adding Holiday 2026.mp4" });
        const { clips } = await client.call<{ clips: ClipCard[] }>("clip.list", {});
        expect(clips).toMatchObject([
            { clipId: id, title: "Holiday 2026", streamer: "alice", stage: "kept", origin: "person", ready: true },
        ]);
        expect(calls().filter((line) => line.startsWith("begins"))).toEqual([
            `begins scan ${id}`,
            `begins preview ${id}`,
            `begins head ${id}`,
        ]);
        expect(existsSync(movie)).toBe(true);
        const before = calls().length;
        // The head failed before, so only that one is tried again.
        expect((await add({ path: movie }))?.result?.clipId).toBe(id);
        expect(calls().slice(before)).toEqual([`begins head ${id}`, `head ${id}`]);

        expect(await add({ path: text })).toMatchObject({
            state: "failed",
            message: "This is no video that the app can read.",
        });
        expect(readdirSync(clipsDir("clips"))).toEqual([id]);
        const refused = (asked: object) => expect(client.call("clip.add", asked)).rejects;
        await refused({ url: "https://www.twitch.tv/alice" }).toThrow("This is a channel");
        await refused({ url: "https://example.com/a" }).toThrow("Give the address of a clip");
        await refused({ path: movie, url: "https://example.com/a" }).toThrow("Give either a file or an address");
    },
    30_000
);

test("a preview is drawn beside what an older renderer left, and nothing of either stays", async () => {
    const movie = join(clipsDir("whole.mp4"));
    mkdirSync(clipsDir(), { recursive: true });
    writeFileSync(movie.replace(".mp4", ".new.mp4"), "half");
    const project = wholeProject({ video: movie, durationUs: 1e6, width: 90, height: 160 });
    const plan = { movie, edit: `${movie}.edit`, saved: `${movie}.saved.json`, project, key: "a", spans: [] };
    await renderPreview(
        plan,
        async (argv) => {
            const out = argv.find((item) => item.endsWith(".mp4")) ?? "";
            expect(existsSync(out)).toBe(false);
            writeFileSync(out, "whole");
            return { code: 0, stdout: '{"ok":true}', stderr: "" };
        },
        new AbortController().signal
    );
    expect(readFileSync(movie, "utf8")).toBe("whole");
    expect(readdirSync(clipsDir()).filter((name) => name.includes(".new"))).toEqual([]);
});

test("a preview that stops after the new movie is there does not pass it for the old edit", async () => {
    const movie = join(clipsDir("cut.mp4"));
    mkdirSync(clipsDir(), { recursive: true });
    const project = wholeProject({ video: movie, durationUs: 1e6, width: 90, height: 160 });
    const plan = { movie, edit: `${movie}.edit`, saved: `${movie}.saved.json`, project, key: "a", spans: [] };
    const draw = async (argv: string[]) => {
        writeFileSync(argv.find((item) => item.endsWith(".mp4")) ?? "", "drawn");
        return { code: 0, stdout: '{"ok":true}', stderr: "" };
    };
    const signal = new AbortController().signal;
    await renderPreview(plan, draw, signal);
    expect(isRendered(plan)).toBe(true);
    // The new movie is in place, and then writing what it shows fails.
    const broken = { ...plan, key: "b", spans: "no list" as unknown as [] };
    await expect(renderPreview(broken, draw, signal)).rejects.toThrow();
    expect(isRendered(plan)).toBe(false);
});

test("a job file of a newer version stays on the disk and takes no other job away", () => {
    const store = newStore();
    store.add({ kind: "clip.scan", key: "a", label: "scan", target: {}, params: {}, by: person });
    const later = join(clipsDir("jobs"), "job-later.json");
    writeFileSync(later, SafeJSON.stringify({ version: 2, job: { kind: "something new" } }));
    expect(store.list()).toHaveLength(1);
    expect(existsSync(later)).toBe(true);
});
