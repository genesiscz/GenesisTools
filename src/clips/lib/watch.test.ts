import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { awayFromDesk } from "@genesiscz/utils/macos/desk-presence";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { Storage } from "@genesiscz/utils/storage/storage";
import { readAuto, setPaused } from "./auto";
import { saveClip } from "./clip";
import { decideClip, PERSON } from "./clip-decision";
import { clipDir, clipsDir } from "./paths";
import { loadSettings, saveLoadSettings } from "./prepare/settings";
import { savePrepareFile } from "./prepare/state";
import { isRealHome } from "./publishers/plan-task";
import { readRecording, type SeenRecording } from "./recording";
import { askOf } from "./service/job-rules";
import { JobStore } from "./service/job-store";
import { batteryHold, busyHold } from "./service/mac-limits";
import { heldBy, type MacNow } from "./service/queue-rules";
import { QUIET_MAC } from "./service/test-service";
import { setProfilesDir } from "./settings";
import { readStreamerMemory } from "./streamer-memory";
import { keepPicture, streamerPicture } from "./streamer-picture";
import { type TickDeps, tick } from "./tick";
import { armTick, disarmTick } from "./tick-task";
import { planRecording, watchSchema } from "./watch";
import { slugNamed, watchStreamer } from "./watch-change";

const before = env.tools.getHome();
let folder = "";

beforeEach(() => {
    if (folder) {
        rmSync(folder, { recursive: true, force: true });
    }

    folder = mkdtempSync(join(tmpdir(), "clips-watch-"));
    env.testing.set("GENESIS_TOOLS_HOME", folder);
});

afterAll(() => {
    env.testing.set("GENESIS_TOOLS_HOME", before);
    rmSync(folder, { recursive: true, force: true });
});

describe("the app's own work leaves him and his Mac alone", () => {
    test("it is quiet only when somebody knows that he is away", () => {
        const here = (locked: boolean | null, idleSeconds: number | null) =>
            !awayFromDesk({ locked, idleSeconds }, 10, { unknown: "here" });
        // A Mac under load does not answer in time, and he typed five seconds ago.
        expect([here(null, null), here(null, 5), here(false, null), here(false, 599)]).toEqual([
            true,
            true,
            true,
            true,
        ]);
        expect([here(true, null), here(null, 600), here(false, 600)]).toEqual([false, false, false]);
        // A push must not be lost, so there the same Mac counts as left alone.
        expect(awayFromDesk({ locked: null, idleSeconds: 5 }, 10)).toBe(true);
    });

    const cells = { minutesToEmpty: null, minutesToFull: null, cycleCount: null };
    const flow = { wallWatts: null, systemWatts: null, batteryWatts: null };
    const power = (source: "ac" | "battery" | "ups", percent: number | null) => ({
        ok: true as const,
        value: {
            ...{ source, adapter: null, flow, reader: "ioreg" as const },
            battery: percent === null ? null : { ...cells, percent, state: "discharging" as const },
        },
    });

    test("a new home works on mains or above half a battery, on a Mac that is neither busy nor hot, and leaves 15 GB free", async () => {
        const auto = await readAuto();
        expect(auto).toMatchObject({ batteryAbove: 50, mostLoad: 200, keepFreeGb: 15 });
        const held = (source: "ac" | "battery" | "ups", percent: number | null) =>
            batteryHold(power(source, percent), auto.batteryAbove);
        expect([held("ac", 8), held("ac", null), held("battery", 51)]).toEqual([null, null, null]);
        expect(held("battery", 50)).toBe(
            "It waits for power: the battery is at 50 %, and the app works by itself above 50 %."
        );
        expect(held("ups", null)).toContain("until this Mac has power again");
        expect(batteryHold({ ok: false, reason: "timeout" }, 50)).toContain("does not say how much power");
        expect(batteryHold(power("battery", 3), null)).toBeNull();

        const heat = (nominal: boolean) => ({ ok: true as const, value: { level: "", cpuSpeedLimit: null, nominal } });
        const busy = (load: number, nominal = true) => busyHold({ load, thermal: heat(nominal) }, auto.mostLoad);
        expect(busy(200)).toBeNull();
        expect([busy(201), busy(20, false)]).toEqual([
            "It waits, because this Mac is busy with other work.",
            "It waits, because this Mac is hot.",
        ]);
        expect(busyHold({ load: 900, thermal: heat(false) }, null)).toBeNull();
    });

    test("each limit holds what the app wants by itself, says why in true numbers, and never holds a person", () => {
        const store = new JobStore(clipsDir("jobs"));
        const ask = (kind: "clip.scan" | "clip.cut" | "clip.titles", by: "app" | "person" | "agent") =>
            askOf(
                store.add({
                    ...{ kind, key: `${kind} ${by}`, label: "Clips of alice", target: {}, params: {} },
                    by: { kind: by, name: null, session: null },
                })
            );
        const night: MacNow = { ...QUIET_MAC, at: Date.now() };
        const why = (mac: Partial<MacNow>, by: "app" | "person" | "agent" = "app") =>
            (["clip.scan", "clip.cut", "clip.titles"] as const).map(
                (kind) => heldBy(ask(kind, by), { ...night, ...mac }, [])?.say ?? null
            );
        const full = "14.9 GB of your disk are free, and the app keeps 15 GB free when it works by itself.";
        expect(why({ freeMb: 14_990 })).toEqual([full, full, full]);
        // Loads cost power too. A chat asks for a page a second, and a title waits for an answer.
        expect(why({ battery: "low" })).toEqual(["low", "low", null]);
        expect(why({ busy: "busy" })).toEqual(["busy", null, null]);
        expect(why({ isQuiet: false })[0]).toContain("until you leave the Mac");

        for (const who of ["person", "agent"] as const) {
            const day = { isQuiet: false, battery: "low", busy: "busy", power: "rule", freeMb: 14_990 };
            expect(why(day, who)).toEqual([null, null, null]);
        }

        expect(why({ freeMb: 900 }, "person")[0]).toStartWith("Your disk is full: Clips of alice waits.");
    });
});

describe("what happens with one recording", () => {
    const startedAt = "2026-01-02T20:00:00.000Z";
    const recording = { access: "open", live: false, durationSec: 18_000, startedAt, goneAt: null } as const;
    const watch = watchSchema.parse({ after: "prepare", count: 8, since: "2026-01-01T00:00:00.000Z" });
    const plan = (change: Partial<Parameters<typeof planRecording>[0]> = {}) =>
        planRecording({
            ...{ recording, watch, isNewest: true, isForbidden: false, waiting: 0, auto: { waiting: 16 } },
            ...change,
        });

    test("every answer", () => {
        const old = { ...recording, startedAt: "2025-12-31T20:00:00.000Z" };
        const answers = [
            plan(),
            plan({ watch: { ...watch, after: "find" } }),
            plan({ watch: { ...watch, after: "nothing" } }),
            plan({ waiting: 16 }),
            plan({ recording: old, isNewest: false }),
            plan({ recording: old }),
            plan({ recording: { ...recording, durationSec: 300 } }),
            plan({ recording: { ...recording, live: true } }),
            plan({ recording: { ...recording, access: "subscribers" } }),
            plan({ recording: { ...recording, goneAt: "2026-01-09T00:00:00.000Z" } }),
            plan({ isForbidden: true }),
        ];
        expect(answers.map(({ does, count, why }) => `${does} ${count}: ${why}`)).toEqual([
            "prepare 8: You chose 8 clips of each stream.",
            "find 0: You chose that the moments are found.",
            "nothing 0: You chose that nothing happens by itself.",
            "find 0: 16 clips of this streamer wait for a look, so only the moments are found.",
            "nothing 0: It is older than your wish.",
            "prepare 8: You chose 8 clips of each stream.",
            "nothing 0: It is shorter than 10 minutes.",
            "nothing 0: The stream still runs.",
            "nothing 0: It is only for subscribers, so it is left alone.",
            "nothing 0: The site took it away.",
            "nothing 0: This streamer does not want clips.",
        ]);
    });
});

/** Day 5 is yesterday evening, so that "the newest one" is a recent one. */
const FIRST = Date.now() - 5 * 24 * 3600_000;
const day = (n: number) => new Date(FIRST + (n - 1) * 24 * 3600_000).toISOString();
const seen = (n: number, change: Partial<SeenRecording> = {}): SeenRecording => ({
    ...{ id: `twitch-${n}`, site: "twitch", url: `https://www.twitch.tv/videos/${n}`, title: `Night ${n}` },
    ...{ streamer: "alice", startedAt: day(n), durationSec: 18_000, live: false, access: "open" },
    ...change,
});

function clock(
    lists: Partial<Record<"kick" | "twitch", SeenRecording[] | Error>>,
    change: Partial<TickDeps> = {},
    closed: readonly string[] = []
) {
    const calls: string[] = [];
    const pictures: Array<string | null> = [];
    const deps: TickDeps = {
        sites: {
            list: async ({ site, channel }) => {
                calls.push(`list ${site} ${channel}`);
                const list = site === "youtube" ? [] : (lists[site] ?? []);

                if (list instanceof Error) {
                    throw list;
                }

                return { recordings: list, picture: `https://site.test/${site}.png` };
            },
            picture: async (_streamer, url) => {
                pictures.push(url);
            },
            isOpen: async ({ id }) => {
                calls.push(`open? ${id}`);
                return !closed.includes(id);
            },
            isGone: async ({ id }) => {
                calls.push(`gone? ${id}`);
                return true;
            },
            recordChat: (url) => calls.push(`chat ${url}`),
        },
        mac: async () => ({ ...QUIET_MAC, at: Date.now() }),
        start: async () => {
            calls.push("start");
            return true;
        },
        arm: async () => {
            calls.push("arm");
        },
        disarm: async () => {
            calls.push("disarm");
        },
        views: async () => undefined,
        ...change,
    };
    return { deps, calls, pictures };
}

const jobs = () => new JobStore(clipsDir("jobs")).list();
const watchAlice = (after: "nothing" | "find" | "prepare", since: number) =>
    watchStreamer("alice", { after, count: 8 }, clock({}).deps, new Date(day(since)));

/** Every file of the home with its time and size. */
function state(dir = folder): string[] {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.parentPath.includes("/logs"))
        .map((entry) => join(entry.parentPath, entry.name))
        .map((path) => `${path} ${statSync(path).mtimeMs} ${statSync(path).size}`)
        .sort();
}

describe("the clock", () => {
    test("the clips whose old movie was removed are named, so that the window hears of them", async () => {
        const { deps } = clock({}, { clean: async () => ["alice-1"] });

        expect((await tick({ deps })).removed).toEqual(["alice-1"]);
        expect((await tick({ deps, dry: true })).removed).toEqual([]);
    });

    test("a new recording gets one job, behind which stands the streamer's name, and the next look adds none", async () => {
        await watchAlice("prepare", 3);
        const { deps, calls } = clock({ twitch: [seen(1), seen(4), seen(5, { live: true }), seen(2)] });
        const first = await tick({ deps });
        expect(first.rows.map(({ recordingId, does, state: now }) => [recordingId, does, now])).toEqual([
            ["twitch-5", "nothing", "nothing"],
            ["twitch-4", "prepare", "new"],
            ["twitch-2", "nothing", "nothing"],
            ["twitch-1", "nothing", "nothing"],
        ]);
        expect(first.started).toBe(true);
        // The stream that runs is written down, so its chat is there tonight.
        expect(calls).toEqual(["list kick alice", "list twitch alice", "chat https://www.twitch.tv/videos/5", "start"]);
        expect(jobs()).toMatchObject([
            {
                by: { kind: "app", name: "watch alice" },
                params: { request: { source: "https://www.twitch.tv/videos/4", count: 8, waitsForChat: true } },
                job: { kind: "prepare", state: "queued", target: { vodId: "twitch-4" } },
            },
        ]);
        expect(readRecording("twitch-2")).toMatchObject({ streamer: "alice", title: "Night 2" });
        expect((await tick({ deps })).rows[1]?.state).toBe("waits");
        expect(jobs()).toHaveLength(1);

        // He stopped it, or it failed: that is an answer, and the clock does not ask again.
        new JobStore(clipsDir("jobs")).change(jobs()[0].job.id, ({ job }) => ({ job: { ...job, state: "cancelled" } }));
        expect((await tick({ deps })).rows[1]?.state).toBe("done");
        expect(jobs()).toHaveLength(1);
    });

    test("the newest recording counts also when it is older than the wish, and one that has clips is left alone", async () => {
        await watchAlice("prepare", 9);
        const { deps } = clock({ twitch: [seen(1), seen(2)] });
        expect((await tick({ deps, dry: true })).rows.map((row) => row.does)).toEqual(["prepare", "nothing"]);
        const source = { kind: "recording" as const, id: "twitch-2", from: "x", title: "", streamer: "alice" };
        const saved = { asked: { count: 8, fromSec: null, toSec: null }, startedAt: "", updatedAt: "", note: null };
        savePrepareFile({ version: 1, source: { ...source, site: "twitch" }, ...saved, clips: [] });
        expect((await tick({ deps, dry: true })).rows[0]?.state).toBe("done");
    });

    test("Twitch does not list who may watch, so the newest ones are asked once, and no job fails on them", async () => {
        await watchAlice("prepare", 9);
        const list = [-30, 1, 2, 3, 4].map((n) => seen(n, { access: "unknown", id: `twitch-${n + 50}` }));
        const first = clock({ twitch: list }, {}, ["twitch-54", "twitch-53"]);
        const { rows } = await tick({ deps: first.deps });
        expect(first.calls.filter((call) => call.startsWith("open?"))).toEqual([
            "open? twitch-54",
            "open? twitch-53",
            "open? twitch-52",
        ]);
        expect(rows.map(({ why, state: now }) => `${now}: ${why}`)).toEqual([
            "nothing: It is only for subscribers, so it is left alone.",
            "nothing: It is only for subscribers, so it is left alone.",
            "new: You chose 8 clips of each stream.",
            "nothing: It is older than your wish.",
            "nothing: It is older than your wish.",
        ]);
        const second = clock({ twitch: list }, {}, ["twitch-54", "twitch-53"]);
        await tick({ deps: second.deps });
        expect(second.calls.filter((call) => call.startsWith("open?"))).toEqual([]);

        // With nothing open in two weeks the clock does not dig in the past.
        const closed = clock({ twitch: [seen(-30, { access: "unknown" })] });
        expect((await tick({ deps: closed.deps, dry: true })).rows[0]?.state).toBe("nothing");
        expect(closed.calls.filter((call) => call.startsWith("open?"))).toEqual([]);
    });

    test("with many clips that wait for a look only the moments are found, and what it adds now counts too", async () => {
        await watchAlice("prepare", 1);
        const source = {
            site: "twitch" as const,
            url: "https://www.twitch.tv/videos/1",
            fromSec: 0,
            toSec: 30,
            chat: null,
        };

        for (const id of Array.from({ length: 10 }, (_, index) => `clip-${index}`)) {
            mkdirSync(clipDir(id), { recursive: true });
            saveClip({
                ...{
                    version: 1,
                    id,
                    title: id,
                    streamer: "alice",
                    language: null,
                    movie: join(clipDir(id), "movie.mp4"),
                },
                ...{ durationSec: 30, source, candidateId: "twitch-1-0", createdAt: day(1) },
                origin: { kind: "moment", momentId: "twitch-1-0" },
            });
        }

        decideClip("clip-0", "kept", PERSON);
        const { deps } = clock({ twitch: [seen(3), seen(4)] });
        // 9 wait and 8 come from the first one, so the second one gets no clips.
        expect((await tick({ deps, dry: true })).rows.map(({ does, count }) => [does, count])).toEqual([
            ["prepare", 8],
            ["find", 0],
        ]);
    });

    test("a dry look changes no file, starts nothing, and still says what would happen", async () => {
        await watchAlice("prepare", 3);
        const files = state();
        const { deps, calls } = clock({ twitch: [seen(4), seen(5, { live: true })] });
        expect((await tick({ deps, dry: true })).rows.map((row) => row.state)).toEqual(["nothing", "new"]);
        expect(state()).toEqual(files);
        expect(calls).toEqual(["list kick alice", "list twitch alice"]);
    });

    test("a run that he stopped does not come back, however many other jobs ended since", async () => {
        await watchAlice("prepare", 3);
        const { deps } = clock({ twitch: [seen(4)] });
        expect((await tick({ deps })).rows[0]?.state).toBe("new");
        const store = new JobStore(clipsDir("jobs"));
        const [run] = store.list();
        store.change(run.job.id, ({ job }) => ({ job: { ...job, state: "cancelled" } }));

        for (let i = 0; i < 55; i += 1) {
            const by = { kind: "app", name: null, session: null } as const;
            const { job } = store.add({
                kind: "captions.pictures",
                key: `${i}`,
                label: "p",
                target: {},
                params: {},
                by,
            });
            store.change(job.id, (saved) => ({ job: { ...saved.job, state: "done" } }));
        }

        expect(store.list().length).toBeLessThan(55);
        expect((await tick({ deps })).rows[0]?.state).toBe("done");
        expect(store.list().filter(({ job }) => job.kind === "prepare")).toHaveLength(1);
    });

    test("nobody looks while all work is stopped or the network is away", async () => {
        await watchAlice("prepare", 3);
        await setPaused(true);
        const stopped = clock({ twitch: [seen(4)] });
        expect(await tick({ deps: stopped.deps })).toMatchObject({ held: "You stopped all work.", rows: [] });
        await setPaused(false);
        const offline = clock({ twitch: [seen(4)] }, { mac: async () => ({ ...QUIET_MAC, at: 0, offline: true }) });
        expect(await tick({ deps: offline.deps })).toMatchObject({ held: "There is no network.", rows: [] });
        expect([...stopped.calls, ...offline.calls]).toEqual([]);
    });

    test("the same stream on two sites counts once, and a main channel that does not answer is no reason to take another", async () => {
        const profiles = join(folder, "profiles");
        mkdirSync(profiles);
        const profile = {
            ...{ slug: "alice", name: "Alice", aliases: ["alice live"], mainPlatform: "kick" },
            platforms: [
                { platform: "twitch", handle: "alice_tv" },
                { platform: "kick", handle: "alicelive" },
            ],
            clippingPolicy: { verdict: "tolerated" },
        };
        writeFileSync(join(profiles, "alice.json"), SafeJSON.stringify(profile));
        await setProfilesDir(profiles);
        expect(await slugNamed("Alice Live")).toBe("alice");
        await watchAlice("prepare", 1);
        const onKick = seen(4, { id: "kick-4", site: "kick", url: "https://kick.com/alicelive/videos/4" });
        const both = clock({ kick: [onKick], twitch: [seen(4)] });
        expect((await tick({ deps: both.deps, dry: true })).rows.map((row) => row.recordingId)).toEqual(["kick-4"]);
        const away = clock({ kick: new Error("Kick is full"), twitch: [seen(4)] });
        expect((await tick({ deps: away.deps, dry: true })).rows).toMatchObject([{ why: "kick: Kick is full" }]);

        const no = { ...profile, clippingPolicy: { verdict: "forbidden" } };
        writeFileSync(join(profiles, "alice.json"), SafeJSON.stringify(no));
        expect((await tick({ deps: both.deps, dry: true })).rows[0]?.why).toContain("does not want clips");
    });

    test("a recording that the site took away is noted once, and then the others say when they go", async () => {
        await watchAlice("nothing", 1);
        await tick({ deps: clock({ twitch: [seen(1), seen(2)] }).deps });
        const later = clock({ twitch: [seen(2)] });
        await tick({ deps: later.deps });
        expect(readRecording("twitch-1")?.goneAt).not.toBeNull();
        await tick({ deps: later.deps });
        expect(later.calls.filter((call) => call.startsWith("gone?"))).toEqual(["gone? twitch-1"]);
        await tick({ deps: clock({ twitch: [seen(2), seen(3)] }).deps });
        expect(readRecording("twitch-3")?.goesAt).toMatchObject({ sure: false });
    });

    test("Kick says the day on which a recording goes, and his picture comes from the first channel that names one", async () => {
        await watchAlice("prepare", 1);
        const goesAt = { at: day(30), sure: true };
        const { deps, pictures } = clock({ twitch: [seen(4, { goesAt })] });
        await tick({ deps });
        expect(readRecording("twitch-4")?.goesAt).toEqual(goesAt);
        expect(jobs()[0]?.dueAt).toBe(day(30));
        expect(pictures).toEqual(["https://site.test/kick.png"]);

        const loads: string[] = [];
        const load = async (url: string, path: string) => {
            loads.push(url);
            writeFileSync(path, "picture");
        };
        await keepPicture("alice", "https://site.test/a.png", { load });
        await keepPicture("alice", "https://site.test/b.png", { load });
        await keepPicture("alice", "https://site.test/c.png", { load, now: Date.now() + 31 * 24 * 3600_000 });
        await keepPicture("bob", "file:///etc/hosts", { load });
        expect(loads).toEqual(["https://site.test/a.png", "https://site.test/c.png"]);
        expect(streamerPicture("alice")).toBe(clipsDir("streamers", "alice.jpg"));
        expect(streamerPicture("bob")).toBeNull();
    });

    test("without anybody to watch and without open work the task goes", async () => {
        await watchAlice("prepare", 1);
        await watchStreamer("alice", { watched: false }, clock({}).deps);
        const { deps, calls } = clock({ twitch: [seen(4)] });
        expect((await tick({ deps })).rows).toEqual([]);
        expect(calls).toEqual(["disarm"]);
    });
});

test("a home of its own never touches the daemon of the real one", async () => {
    await armTick();
    const tasks = readFileSync(genesisToolsDir("daemon", "config.json"), "utf8");
    expect(tasks).toContain('"clips-tick"');
    expect(genesisToolsDir("daemon")).toStartWith(folder);
    expect(isRealHome()).toBe(false);
    await disarmTick();
    expect(readFileSync(genesisToolsDir("daemon", "config.json"), "utf8")).not.toContain('"clips-tick"');
});

test("the daily preparation becomes a watch for each name, once", async () => {
    const storage = new Storage("clips");
    const daily = { on: true, streamers: ["alice", "https://kick.com/bob_live"], count: 6, at: "07:00" };
    await storage.setConfigValue("prepareDaily", daily);
    await storage.setConfigValue("load", { maxLoad: 50 });
    const { deps, calls } = clock({});
    await tick({ deps });
    expect(calls.filter((call) => call === "arm")).toEqual(["arm"]);
    expect(readStreamerMemory("alice").watch).toMatchObject({ after: "prepare", count: 6 });
    expect(readStreamerMemory("bob-live")).toMatchObject({
        watch: { after: "prepare", count: 6 },
        pages: [{ site: "kick", handle: "bob_live" }],
    });
    const config = readFileSync(clipsDir("config.json"), "utf8");
    expect(config).not.toContain("prepareDaily");
    expect(config).toContain("maxLoad");
    await watchStreamer("alice", { after: "nothing" }, deps);
    await tick({ deps });
    expect(readStreamerMemory("alice").watch?.after).toBe("nothing");
});

test("a config key with the name of an object method does not stop the reading of the limits", async () => {
    await new Storage("clips").setConfigValue("auto", { constructor: 1, dropDays: "x", outDays: 9 });
    expect(await readAuto()).toMatchObject({ dropDays: 7, outDays: 9 });
});

test("two changes of how hard prepare may work keep each other", async () => {
    await Promise.all([saveLoadSettings({ maxLoad: 50 }), saveLoadSettings({ threads: 2 })]);
    expect(await loadSettings()).toEqual({ maxLoad: 50, threads: 2 });
});
