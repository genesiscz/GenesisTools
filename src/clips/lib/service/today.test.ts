import { afterAll, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { isObject } from "@genesiscz/utils/object";
import { projectPathFor, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { z } from "zod";
import { buildActivity } from "../activity";
import { setPaused } from "../auto";
import { PLACES_VERSION, saveCandidates } from "../candidates";
import { ratedWith } from "../chat-load";
import { listClips, readClip, saveClip } from "../clip";
import { clipCards, openRuns } from "../clip-cards";
import { decideClip, PERSON } from "../clip-decision";
import { nameOf } from "../clip-name";
import { acceptProposals, proposeForMovie } from "../clip-proposals";
import { saveFacts } from "../facts";
import { forgetLearned, learnedOf } from "../learned";
import { clipDir, clipsDir } from "../paths";
import { changePieces, cutOps } from "../pieces";
import { savePostChoice } from "../post-choice";
import { draftRows } from "../prepare/rows";
import {
    CLIP_STEPS,
    newSteps,
    type PreparedClip,
    type PrepareFile,
    saveDraft,
    savePrepareFile,
} from "../prepare/state";
import { type PostRecord, savePost } from "../publishers/post-record";
import { fakePosting } from "../publishers/test-posting";
import { noteChatFile, noteRecording } from "../recording";
import { changeStreamerMemory, learnWords, readStreamerMemory } from "../streamer-memory";
import { joinStreamer, keepApart, separateStreamer } from "../streamer-names";
import { streamerPage, streamerRows } from "../streamer-pages";
import { factsWith, HEAD, heads, SOURCE, speech, WEBCAM } from "../test-facts";
import { watchSchema } from "../watch";
import { jobName, streamName, whatCame } from "./job-names";
import { isOpen, JobStore, type SavedJob } from "./job-store";
import { JobQueue } from "./jobs";
import { startClipsService } from "./service";
import { type Ask, factsOf, wrongOnes } from "./test-numbers";
import { fakePrepare, QUIET_MAC, quietClock, quietMac } from "./test-service";
import { readToday } from "./today";
import { workAsks } from "./work-asks";

const NO_QUEUE = { saved: () => [], waitOf: () => null };
const before = env.tools.getHome();
const NOW = Date.now();
const HOUR = 3600_000;
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
let folder = "";

beforeEach(() => {
    if (folder) {
        rmSync(folder, { recursive: true, force: true });
    }

    folder = mkdtempSync(join(tmpdir(), "clips-today-"));
    env.testing.set("GENESIS_TOOLS_HOME", folder);
});

afterAll(() => {
    env.testing.set("GENESIS_TOOLS_HOME", before);
    rmSync(folder, { recursive: true, force: true });
});

function parts() {
    const store = new JobStore(clipsDir("jobs"));
    const jobs = new JobQueue({ store, mac: async () => ({ ...QUIET_MAC, at: Date.now(), isQuiet: false }) });
    return { store, jobs, posting: fakePosting().deps };
}

const recorded = (id: string, streamer: string, hours: number, more = {}) =>
    noteRecording({
        ...{ id, site: "twitch", url: `https://www.twitch.tv/videos/${id}`, title: `${id} | !sub !discord`, streamer },
        ...{ startedAt: ago(hours), durationSec: 7200, live: false, access: "open", ...more },
    });

function clip(id: string, more = {}) {
    mkdirSync(clipDir(id), { recursive: true });
    const source = {
        site: "twitch" as const,
        url: "https://www.twitch.tv/videos/1",
        fromSec: 0,
        toSec: 30,
        chat: null,
    };
    return saveClip({
        ...{ version: 1, id, title: id, streamer: "alice", language: null, movie: join(clipDir(id), "movie.mp4") },
        ...{ durationSec: 30, source, candidateId: null, createdAt: ago(200), origin: { kind: "file" }, ...more },
    });
}

test("last night's stream of somebody he watches shows before anything is made of it, and he can have it now", async () => {
    changeStreamerMemory("alice", () => ({ watch: watchSchema.parse({ after: "prepare", count: 8 }) }));
    recorded("twitch-1", "alice", 12);
    recorded("twitch-2", "alice", 90);
    recorded("twitch-3", "bob", 12);
    recorded("twitch-4", "alice", 1, { live: true });
    const { store, jobs, posting } = parts();
    store.add({
        ...{ key: "a", label: "Clips of the night", params: { request: { count: 8 } } },
        ...{ target: { vodId: "twitch-1" }, by: { kind: "app", name: "watch alice", session: null } },
        kind: "prepare",
    });
    jobs.handle("prepare", z.looseObject({}), async (_params, { id }) => {
        // The first step that needs the whole Mac waits for the night.
        const target = { vodId: "twitch-1" };
        await jobs.turn(
            id,
            { lane: "heavy", step: { at: 0, of: 0, text: "Finding the moments" }, target },
            async () => {}
        );
        return null;
    });
    jobs.open();
    const until = Date.now() + 5000;

    while (!jobs.list().some(({ id }) => jobs.waitOf(id)?.code === "hours") && Date.now() < until) {
        await Bun.sleep(10);
    }

    const today = await readToday({ jobs, posting }, NOW);
    expect(today.streams).toMatchObject([
        {
            recordingId: "twitch-1",
            title: "twitch-1",
            clips: [],
            chat: null,
            note: expect.stringContaining("the night"),
        },
    ]);
    expect(today.live).toEqual([{ streamer: "alice", site: "twitch", since: ago(1) }]);
    expect(today.asks).toHaveLength(1);
    expect(today.asks[0]?.text).toContain("8 clips take about 13 minutes.");
    expect(today.asks[0]?.answers).toEqual([
        { label: "Make them now", method: "job.first", params: { jobId: jobs.list()[0]?.id } },
    ]);

    // His click makes the waiting run his in the middle of it, by day.
    jobs.first(jobs.list()[0]?.id ?? "", { kind: "person", name: null, session: null });
    const done = Date.now() + 5000;

    while (!jobs.idle() && Date.now() < done) {
        await Bun.sleep(10);
    }

    expect(jobs.list()).toMatchObject([{ state: "done" }]);
    expect((await readToday({ jobs, posting }, NOW)).asks).toEqual([]);
    jobs.close();
});

test("an old stream shows as long as one of its clips waits for a word, and views show when they moved", async () => {
    recorded("twitch-9", "alice", 400);

    for (const id of ["twitch-9-10", "twitch-9-20"]) {
        clip(id, { candidateId: id, origin: { kind: "moment", momentId: id } });
    }

    const { jobs, posting } = parts();
    expect((await readToday({ jobs, posting }, NOW)).streams[0]?.clips).toHaveLength(2);
    decideClip("twitch-9-10", "kept", PERSON);
    expect((await readToday({ jobs, posting }, NOW)).streams).toHaveLength(1);
    decideClip("twitch-9-20", "dropped", PERSON);
    expect((await readToday({ jobs, posting }, NOW)).streams).toHaveLength(0);

    // Each is a day old when it is counted, and the last one stands far above the others.
    for (const [index, count] of [100, 200, 300, 900].entries()) {
        const id = `out-${index}`;
        clip(id);
        const start = index === 3 ? 26 : 200 + index;
        savePost({
            ...{
                version: 1,
                clipId: id,
                channelId: "mixed",
                platform: "tiktok",
                publisher: "tiktok",
                state: "published",
            },
            ...{ message: null, url: "https://site.test/1", afterwards: [], movie: "", caption: "", fingerprint: "" },
            ...{ remote: null, startedAt: ago(start), updatedAt: ago(start) },
            views: [
                { at: ago(start - 1), count: 10 },
                { at: ago(start - 24), count },
            ],
        });
    }

    // Old posts whose views were read for the first time now: how many are new is known only from the second reading on.
    for (const [id, counts] of [
        ["old-1", [50_000]],
        ["old-2", [50_000, 50_300]],
    ] as const) {
        clip(id);
        const text = { message: null, url: null, afterwards: [], movie: "", caption: "", fingerprint: "" };
        savePost({
            ...{ version: 1, clipId: id, channelId: "mixed", platform: "youtube", publisher: "youtube" },
            ...{ ...text, state: "published", remote: null, startedAt: ago(740), updatedAt: ago(720) },
            out: { at: ago(720), by: "site" },
            views: counts.map((count, at) => ({ at: ago(5 - at), count })),
        });
    }

    const { views } = await readToday({ jobs, posting }, NOW);
    expect(views.filter(({ platform }) => platform === "youtube")).toMatchObject([{ clipId: "old-2", more: 300 }]);
    expect(views.filter(({ platform }) => platform === "tiktok")).toEqual([
        { clipId: "out-3", platform: "tiktok", now: 900, more: 900, usual: 200 },
    ]);
});

const done = { state: "done" as const, message: null, at: ago(1) };
const moment = (clipId: string, steps: Partial<PreparedClip["steps"]> = {}): PreparedClip => ({
    ...{ momentId: clipId, stream: "twitch-1", clipId, peakSec: 10, clipped: null, title: null, score: 1 },
    ...{ reasons: [], why: [], file: null, steps: { ...newSteps(), ...steps } },
});
const prepared = (source: Partial<PrepareFile["source"]>, clips: PreparedClip[], note: string | null = null) =>
    savePrepareFile({
        ...{ version: 1, asked: { count: 3, fromSec: null, toSec: null }, startedAt: ago(2), updatedAt: ago(1) },
        ...{ note, clips },
        source: {
            ...{ kind: "recording", id: "twitch-1", from: "https://www.twitch.tv/videos/1", title: "Night" },
            ...{ streamer: "alice", site: "twitch", ...source },
        },
    });

/** A run as the queue saves it. */
function run(source: string, job: Partial<SavedJob["job"]>, label = `Clips of ${source}`): SavedJob {
    const store = new JobStore(clipsDir("jobs"));
    const by = { kind: "person", name: null, session: null } as const;
    const saved = store.add({
        kind: "prepare",
        key: `${source} ${label}`,
        label,
        target: {},
        params: { request: { source } },
        by,
    });
    return { ...saved, job: { ...saved.job, ...job } };
}

test("a job has the name of a clip, a stream or a folder, and says what came of it", () => {
    clip("kick-clip-1", { title: "The bridge" });
    recorded("twitch-1000001", "alice", 12);
    const named = (source: string) => jobName(run(source, {}));
    expect(named("clip:kick-clip-1")).toBe('The clip "The bridge"');
    expect(named("clip:gone")).toBe("A clip");
    expect(named("/invented/Movies/Holiday 2026")).toBe('The folder "Holiday 2026"');
    expect(named("https://www.twitch.tv/videos/1000001")).toBe('Clips of "twitch-1000001"');
    expect(named("https://www.twitch.tv/videos/1000002")).toBe("Clips of a stream on Twitch");
    expect(named("alice")).toBe("Clips of alice");
    expect(jobName(run("alice", {}, "Clips of Night"))).toBe("Clips of Night");
    expect(streamName("kick-0a1b")).toBe("a stream on Kick");

    const ended = (id: string) => whatCame(run(id, { state: "done", result: { vodId: id } }));
    prepared({ kind: "folder", id: "folder-a", from: "/invented/Movies" }, []);
    expect(ended("folder-a")).toBe("There is no clip in this folder that the app can read.");
    prepared({}, [], "Nothing stands out here: no loud moment");
    expect(ended("twitch-1")).toBe("Nothing stands out here: no loud moment.");
    const ready = { cut: done, scan: done, propose: done, preview: done };
    prepared({}, [moment("a", ready), moment("b", { cut: done, scan: { ...done, state: "failed" } })]);
    expect(ended("twitch-1")).toBe("1 clip is ready to look at. 1 clip could not be made.");
    expect(whatCame(run("twitch-1", { state: "failed" }))).toBeNull();
});

test("a clip finds in the one reading of the queue the run that two searches of it found", () => {
    const sources = ["https://example.com/v/1", "https://example.com/v/2", "twitch-1000001", "clip:c1", "clip:c2"];
    const rows = Array.from({ length: 80 }, (_, i) =>
        run(sources[i % 7] ?? "folder-x", {
            state: i % 11 === 0 ? "done" : "queued",
            target: { vodId: i % 3 === 0 ? undefined : `vod-${i % 9}` },
        })
    );
    const asked = (row: SavedJob) => (row.params as { request: { source: string } }).request.source;
    const open = rows.filter((row) => isOpen(row) && row.job.kind === "prepare");
    const runFor = openRuns(rows);

    for (const clipId of ["c1", "c2", "c3"]) {
        for (let vod = 0; vod < 12; vod++) {
            const source = { id: `vod-${vod}`, from: sources[vod % sources.length] };
            const own = open.find((row) => asked(row) === `clip:${clipId}`);
            const stream = open.find(
                (row) => row.job.target.vodId === source.id || [source.from, source.id].includes(String(asked(row)))
            );
            const found = runFor(clipId, { source } as PrepareFile);
            expect(found?.run).toBe(own ?? stream);
            expect(found?.isOwn).toBe(own ? true : found && false);
        }
    }
});

test("a clip that is made says how far it is, also when somebody asked for it alone", () => {
    const own = clip("a");
    writeFileSync(own.movie, "");
    const queue = (rows: SavedJob[]) => ({ saved: () => rows, waitOf: () => null });
    const card = (rows: SavedJob[]) => clipCards([own], queue(rows))[0];
    prepared({}, [moment("a", { cut: done })]);
    expect(card([])).toMatchObject({ step: "It was stopped before anybody looked at it.", making: null });
    const target = { vodId: "clip-a", clipId: "a", url: "scan:clip-a" };
    const alone = run("clip:a", { state: "running", target });
    expect(isOpen(alone)).toBe(true);
    expect(card([alone])).toMatchObject({
        ready: false,
        step: "Being made, 2 of 5: his face.",
        making: { at: 2, of: 5, what: "his face" },
    });
    const before = run("clip:a", { state: "running", target: { url: "clip:a" } });
    expect(card([before])?.making).toEqual({ at: 2, of: 5, what: "his face" });
    expect(card([run("clip:a", { state: "queued" })])).toMatchObject({ step: "It waits for its turn.", making: null });

    // The file of the clip alone is ready, and the one of its stream still has open steps.
    prepared({ kind: "clip", id: "clip-a", from: "clip:a" }, [
        moment("a", { cut: done, scan: done, propose: done, preview: done }),
    ]);
    prepared({}, [moment("a", { cut: done })]);
    expect(card([])?.ready).toBe(true);
});

test("a clip is called by what was written for it, then by its hook, then by its second, and never like its whole stream", () => {
    recorded("twitch-1", "alice", 12);
    const range = "twitch-1-range-100-130";
    const cut = {
        fromSec: 100,
        toSec: 130,
        site: "twitch" as const,
        url: "https://www.twitch.tv/videos/1",
        chat: null,
    };
    const { movie } = clip(range, { candidateId: range, title: "twitch-1", source: cut });
    const card = () => clipCards([readClip(range)], NO_QUEUE)[0];
    writeFileSync(movie, "movie");
    expect(card()?.title).toBe("alice, 1:40");
    expect(nameOf(clip("own", { title: "He falls off the bridge" }))).toBe("He falls off the bridge");

    const whole = wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE });
    const text = { x: 0.5, y: 0.7, size: 0.05, style: "plate" as const };
    writeProject(projectPathFor(movie), {
        ...whole,
        clips: [{ ...whole.clips[0], fromUs: 8_000_000 }],
        texts: [
            { ...text, id: "t1", startUs: 20_000_000, endUs: 24_000_000, text: "Much later" },
            { ...text, id: "t2", startUs: 8_000_000, endUs: 11_000_000, text: "Alice against\nthe bridge" },
        ],
    });
    expect(card()?.title).toBe("Alice against the bridge");
    savePostChoice(movie, { title: "The bridge wins" });
    expect(card()?.title).toBe("The bridge wins");
});

test("a finished clip has the length, the laughs and the colour of what is left in it, and knows when it is too old", () => {
    const { movie } = clip("a");
    const [card, again] = [() => clipCards([readClip("a")], NO_QUEUE)[0], join(clipDir("a"), "exports")];
    writeFileSync(movie, "movie");
    const sound = (label: "laugh" | "shout", fromSec: number, toSec: number) =>
        ({ kind: "sound", label, fromSec, toSec, score: 0.9 }) as const;
    saveFacts({ ...factsWith([sound("laugh", 2, 3), sound("shout", 12, 15), sound("laugh", 24, 25)]), movie });
    expect(card()).toMatchObject({ playsSec: null, preview: null, previewIsNow: false, main: "shout" });

    const whole = wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE });
    writeProject(projectPathFor(movie), {
        ...whole,
        clips: [
            { ...whole.clips[0], fromUs: 10_000_000, toUs: 14_000_000 },
            { ...whole.clips[0], id: "c2", fromUs: 20_000_000, toUs: 30_000_000 },
        ],
    });
    mkdirSync(again);
    writeFileSync(join(again, "a.mp4"), "movie");
    expect(card()).toMatchObject({ durationSec: 30, playsSec: 14, previewIsNow: true });
    expect(card()?.marks).toEqual([
        { reason: "shout", fromSec: 2, toSec: 4, say: "He shouts, 0:02 to 0:04" },
        { reason: "laugh", fromSec: 8, toSec: 9, say: "He laughs, 0:08 to 0:09" },
    ]);
    const later = new Date(Date.now() + 5000);
    utimesSync(projectPathFor(movie), later, later);
    expect(card()?.previewIsNow).toBe(false);
    // Nobody saved where its cuts were, so no second of the clip's own movie says anything about it.
    expect(card()?.marks).toBeUndefined();
});

test("the number beside Posting is what still goes out or waits for him, and no post that is out", async () => {
    clip("a");
    const text = { message: null, url: null, afterwards: [], movie: "", caption: "", fingerprint: "" };
    const save = (platform: PostRecord["platform"], state: PostRecord["state"], more = {}) =>
        savePost({
            ...{ version: 1, clipId: "a", channelId: "mixed", platform, publisher: "manual", state },
            ...{ ...text, remote: null, startedAt: ago(1), updatedAt: ago(1), ...more },
        });
    const posts = async () => (await streamerRows(clipCards(listClips(), NO_QUEUE))).map((row) => row.counts.posts);
    save("tiktok", "published");
    expect(await posts()).toEqual([0]);
    save("youtube", "needs-person");
    save("instagram", "planned");
    expect(await posts()).toEqual([2]);
    save("instagram", "planned", { cancelledAt: ago(0) });
    expect(await posts()).toEqual([1]);
});

test("two names of one person are put together by him alone, and he can take it back", async () => {
    recorded("youtube-1", "alicetv", 12, { site: "youtube" });
    recorded("twitch-1", "alice", 12);
    clip("a");
    clip("b", { streamer: "alicetv" });
    const { jobs, posting } = parts();
    const today = () => readToday({ jobs, posting }, NOW);
    const asks = (await today()).asks;
    expect(asks.map(({ text }) => text)).toEqual([
        "Is alicetv the same person as alice?",
        "You have clips of alice. Shall I watch him?",
    ]);
    expect(asks[0]).toMatchObject({
        costs: "Both have the same name.",
        answers: [{ method: "streamer.join", undo: { method: "streamer.separate" } }, { method: "streamer.apart" }],
    });

    joinStreamer("alicetv", "alice");
    const names = async () =>
        (await streamerRows(clipCards(listClips(), NO_QUEUE))).map((row) => [row.slug, row.counts.clips]);
    expect(await names()).toEqual([["alice", 2]]);
    expect((await today()).asks.map(({ key }) => key)).toEqual(["watch:alice"]);
    expect(await streamerPage("alicetv", [])).toMatchObject({
        row: { slug: "alice" },
        names: ["alicetv"],
        recordings: 2,
    });

    separateStreamer("alicetv");
    expect(await names()).toEqual([
        ["alice", 1],
        ["alicetv", 1],
    ]);
    keepApart("alicetv", "alice");
    changeStreamerMemory("alice", () => ({ watch: watchSchema.parse({}) }));
    expect((await today()).asks.map(({ key }) => key)).toEqual(["watch:alicetv"]);
});

test("putting two names together makes the app do no more, and taking it back gives back exactly what was", () => {
    const watching = (name: string) => readStreamerMemory(name).watch;
    const chosen = watchSchema.parse({ after: "prepare", count: 8 });
    changeStreamerMemory("alicetv", () => ({ watch: chosen }));

    joinStreamer("alicetv", "alice");
    expect(watching("alice")).toMatchObject({ after: "nothing" });
    separateStreamer("alicetv");
    expect([watching("alice"), watching("alicetv")]).toEqual([null, chosen]);

    // A third name that stood under the second one, and what he chose after the answer stays.
    joinStreamer("aliceyt", "alicetv");
    joinStreamer("alicetv", "alice");
    expect(() => separateStreamer("aliceyt")).toThrow("First take back that alicetv is alice");
    separateStreamer("alicetv");
    expect([readStreamerMemory("aliceyt").sameAs, watching("alice")]).toEqual(["alicetv", null]);
    separateStreamer("aliceyt");
    expect(readStreamerMemory("aliceyt").sameAs).toBeNull();

    joinStreamer("alicetv", "alice");
    changeStreamerMemory("alice", () => ({ watch: chosen }));
    separateStreamer("alicetv");
    expect(watching("alice")).toEqual(chosen);
});

test("what was learned from a streamer is a list, and each part of it can be forgotten alone", () => {
    changeStreamerMemory("alice", () => ({
        effects: {
            "punch-in": { accepted: 4, dropped: 0, droppedInARow: 0 },
            "chat-storm": { accepted: 1, dropped: 5, droppedInARow: 5 },
        },
        webcamBox: { x: 0.75, y: 0, width: 0.25, height: 0.3 },
    }));
    learnWords("alice", [{ was: "quer", now: "kvér" }]);
    const [storm, camera, word, punch, ...others] = learnedOf("alice");
    expect(others).toEqual([]);
    expect(storm).toMatchObject({ key: "effect:chat-storm", so: "It does not come any more." });
    expect(storm?.say).toEndWith("was kept once and taken out 5 times.");
    expect(camera?.say).toBe("His camera stands at the top right.");
    expect(word?.say).toBe('He says "kvér", not "quer".');
    expect(punch).toMatchObject({ key: "effect:punch-in", so: null });

    const left = forgetLearned("alice", "effect:chat-storm");
    expect(left.map(({ key }) => key)).toEqual(["camera", "word:quer kvér", "effect:punch-in"]);
    expect(() => forgetLearned("alice", "effect:chat-storm")).toThrow("forgotten already");
    forgetLearned("alice", "word:quer kvér");
    forgetLearned("alice", "camera");
    expect(learnedOf("alice").map(({ key }) => key)).toEqual(["effect:punch-in"]);
});

const STREAM = { id: "twitch-1000001", from: "https://www.twitch.tv/videos/1000001" };
const madeUpTo = (id: string, steps: number) =>
    moment(id, Object.fromEntries(CLIP_STEPS.slice(0, steps).map((step) => [step, done])));

/** What a run leaves beside each clip that it made. */
function drafted(clipId: string): void {
    saveDraft({
        ...{ version: 1, clipId, sourceId: "twitch-1000001", state: "draft", notes: [], left: null, quality: "low" },
        ...{ preview: null, poster: null, preparedAt: ago(2) },
    });
}

test("a clip that he makes ready alone is ready and stands once in the list, although the file of its stream says stopped", () => {
    const id = "twitch-1000001-1";
    const origin = { kind: "moment" as const, momentId: id };
    writeFileSync(clip(id, { candidateId: id, origin }).movie, "movie");
    drafted(id);
    prepared(STREAM, [{ ...madeUpTo(id, 3), reasons: ["1 viewer made a clip of it, seen 3 times"] }]);
    expect(draftRows().map(({ ready }) => ready)).toEqual([false]);
    const { jobs } = parts();
    expect(workAsks(jobs).map(({ key }) => key)).toEqual(["words:twitch-1000001"]);
    prepared({ kind: "clip", id: `clip-${id}`, from: `clip:${id}` }, [madeUpTo(id, 6)]);
    expect(draftRows().map(({ clipId, sourceId, ready }) => [clipId, sourceId, ready])).toEqual([
        [id, "twitch-1000001", true],
    ]);
    // Why it was chosen stands only in the file of the stream, and nobody is asked twice about the words of one clip.
    const [card] = clipCards([readClip(id)], { saved: () => [], waitOf: () => null });
    expect(card).toMatchObject({ ready: true, main: "viewers", origin: "viewers" });
    expect(workAsks(jobs).map(({ key }) => key)).toEqual(["words:twitch-1000001"]);
});

test("a card knows the viewer who made the clip, and a full video of many clips", () => {
    const origin = { kind: "compilation" as const, compilation: "best-of" };
    const made = [clip("file-c", { clippedBy: "carol" }), clip("compilation-best-of", { origin }), clip("file-d")];
    const cards = clipCards(made, { saved: () => [], waitOf: () => null });
    expect(cards.map((card) => [card.origin, card.clippedBy])).toEqual([
        ["viewers", "carol"],
        ["compilation", null],
        ["person", null],
    ]);
});

test("clips that were made one by one are asked about together, and a yes counts for all of them", () => {
    const ids = ["file-a", "file-b"];

    for (const id of ids) {
        writeFileSync(clip(id).movie, "movie");
        drafted(id);
        prepared({ kind: "clip", id: `clip-${id}`, title: id, from: `clip:${id}` }, [madeUpTo(id, 6)]);
        const [ask, ...others] = workAsks(parts().jobs);
        expect(others).toEqual([]);

        if (id === "file-a") {
            expect(ask?.text).toBe('The clip "file-a" has no words, so no captions. Write down what is said?');
            expect(ask?.answers[0]?.params).toEqual({ sourceId: "clip-file-a", confirmed: true });
        } else {
            expect(ask?.text).toBe("2 clips have no words, so no captions. Write down what is said?");
            expect(ask?.costs).toBe("2 clips, 1 min of sound, about 14 s of work");
            const { sourceId, also } = ask?.answers[0]?.params ?? {};
            expect([sourceId, ...(Array.isArray(also) ? also : [])].toSorted()).toEqual(["clip-file-a", "clip-file-b"]);
        }
    }
});

test("more clips without words than one yes can take become two questions", () => {
    for (let number = 1; number <= 202; number++) {
        const id = `file-${number}`;
        writeFileSync(clip(id).movie, "movie");
        drafted(id);
        prepared({ kind: "clip", id: `clip-${id}`, title: id, from: `clip:${id}` }, [madeUpTo(id, 6)]);
    }

    const sizes = workAsks(parts().jobs).map(({ answers }) => {
        const also = answers[0]?.params.also;
        return 1 + (Array.isArray(also) ? also.length : 0);
    });
    expect(sizes.toSorted((a, b) => b - a)).toEqual([201, 1]);
});

/** A recording with its chat, its viewers' clips and six moments, and four clips of it in every state. */
async function invented(): Promise<void> {
    const url = "https://www.twitch.tv/videos/1000001";
    const dir = clipsDir("vods", "twitch-1000001");
    recorded("twitch-1000001", "alice", 30, { url });
    recorded("twitch-1000002", "alice", 60);
    const chat = join(dir, "chat.jsonl");
    const people = ["bob", "carol", "dave"];
    const line = (atSec: number, name: string, text: string, type = "message") =>
        `${SafeJSON.stringify({ offsetSec: atSec, type, user: { id: name, name }, text, emotes: [] }, { strict: true })}\n`;

    for (let second = 0; second < 90; second += 1) {
        appendFileSync(chat, line(second * 10, people[second % 3], second % 9 ? "LUL" : "!points"));
    }

    appendFileSync(chat, line(5, "bob", "bob subscribed", "sub"));
    const read = { reader: "twitch-replay", version: 99, fromSec: 0, toSec: 7200 };
    noteChatFile("twitch-1000001", { file: "chat.jsonl", ...read });
    const cut = (n: number) => ({
        ...{ atSec: 100 + (n % 2) * 400, durationSec: 30, title: "The fall", views: 4, url: `${url}/${n}`, id: `${n}` },
        ...{ createdAt: ago(20), maker: null },
    });
    writeFileSync(
        join(dir, "viewer-clips.json"),
        SafeJSON.stringify({
            version: 2,
            fetchedAt: ago(0),
            total: 5,
            clips: [1, 2, 3, 4, 5].map((n) => cut(n)),
        })
    );
    const states = ["new", "kept", "dropped", "new", "new", "kept"] as const;
    const vod = {
        ...{ id: "twitch-1000001", url, site: "twitch" as const, title: "Night" },
        ...{ streamer: "alice", durationSec: 7200, chat },
    };
    saveCandidates({
        // Rated with the chat as it is, or the site would be asked for the moments again.
        ...{ version: 1, foundAt: ago(1), placesVersion: PLACES_VERSION, ...ratedWith(vod), vod },
        candidates: states.map((state, n) => ({
            ...{ id: `twitch-1000001-${n}`, vodUrl: url, fromSec: n * 100, toSec: n * 100 + 30, score: 6 - n, state },
            ...{ reasons: ["3 viewers made a clip of it, seen 12 times"], peakSec: n * 100 + 20 },
        })),
    });
    await buildActivity({ url });
    const sounds = [
        { kind: "sound" as const, fromSec: 19.9, toSec: 20.7, label: "shout" as const, score: 0.8 },
        { kind: "sound" as const, fromSec: 2.4, toSec: 5.6, label: "laugh" as const, score: 0.7 },
        // Each piece grows when it is rounded, so the sum of the whole must be the one of the rounded pieces.
        ...[0, 6, 12, 24].map((from) => ({
            ...{ kind: "sound" as const, fromSec: from + 0.4, toSec: from + 3.6, label: "music" as const, score: 0.9 },
        })),
    ];
    const seen = [
        { kind: "webcam-box" as const, fromSec: 0, toSec: 30, box: WEBCAM, score: 0.9 },
        ...heads(0, 30, () => HEAD, null),
        ...speech(1, "At last we do it today, my friends."),
        ...speech(21, "That is not possible, I give up."),
        { kind: "loudness" as const, atSec: 20, z: 4.4 },
        ...sounds,
    ];
    const source = { site: "twitch" as const, url, toSec: 130, chat: null };

    for (const n of [1, 2, 3, 4]) {
        const id = `twitch-1000001-${n}`;
        const { movie } = clip(id, { candidateId: id, source: { ...source, fromSec: n * 100 } });
        writeFileSync(movie, "movie");
        writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }));
        saveFacts({ ...factsWith(seen), movie });
        const { proposals } = await proposeForMovie(movie);
        const kinds = n === 1 ? ["good-part", "acting-captions"] : ["acting-captions"];
        await acceptProposals(
            movie,
            proposals.filter(({ effect }) => kinds.includes(effect)).map((item) => item.id)
        );
        drafted(id);
    }

    await changePieces(readClip("twitch-1000001-2").movie, () => cutOps(8, 11.5), "cut");
    prepared(
        STREAM,
        [1, 2, 3, 4].map((n) => madeUpTo(`twitch-1000001-${n}`, n === 3 ? 4 : 6))
    );
    decideClip("twitch-1000001-1", "kept", PERSON);
    decideClip("twitch-1000001-4", "dropped", PERSON);
    mkdirSync(join(clipDir("twitch-1000001-1"), "exports"));

    for (const name of ["one.mp4", "two.mp4", ".half.mp4"]) {
        writeFileSync(join(clipDir("twitch-1000001-1"), "exports", name), "movie");
    }

    for (const [n, platform, state] of [
        [1, "tiktok", "published"],
        [2, "youtube", "scheduled"],
    ] as const) {
        savePost({
            ...{ version: 1, clipId: `twitch-1000001-${n}`, channelId: "mixed", platform, publisher: platform, state },
            ...{ message: null, url: "https://site.test/1", afterwards: [], movie: "", caption: "", fingerprint: "" },
            ...{ remote: null, startedAt: ago(30), updatedAt: ago(30), views: [{ at: ago(2), count: 120 * n }] },
        });
    }
}

test("each number that the window gets is the one of the files, and each sentence can be said", async () => {
    await invented();
    // Nothing starts, so the files stay as they are while they are read.
    await setPaused(true);
    const deps = { clock: quietClock, posting: fakePosting().deps, prepare: fakePrepare(1) };
    const started = await startClipsService({ dir: join(folder, "svc"), idleMs: 0, mac: quietMac, deps });

    if (started.status !== "started") {
        throw new Error(started.status);
    }

    const { service } = started;
    const client = await RpcSocketClient.connect({
        socket: service.entry.socket,
        logScope: "clips-test",
        label: "clips",
    });

    try {
        await client.call("prepare.start", { source: "alice", count: 2 });
        const ask: Ask = (method, params) => client.call(method, params ?? {});
        const facts = await factsOf(ask, clipsDir());
        expect(wrongOnes(facts)).toEqual([]);
        expect(facts.length).toBeGreaterThan(100);

        // The check itself: one more in every number of one answer, and it finds each of them.
        const more = (value: unknown): unknown =>
            typeof value === "number"
                ? value + 1
                : Array.isArray(value)
                  ? value.map(more)
                  : isObject(value)
                    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, more(item)]))
                    : value;
        const missed: string[] = [];

        for (const method of [
            "overview",
            "streamers.list",
            "streamer.recordings",
            "clip.list",
            "work.get",
            "night.get",
        ]) {
            const bent: Ask = async (name, params) =>
                name === method ? more(await ask(name, params)) : ask(name, params);
            missed.push(...(wrongOnes(await factsOf(bent, clipsDir())).length > 0 ? [] : [method]));
        }

        expect(missed).toEqual([]);
    } finally {
        client.close();
        service.stop("test");
        await service.stopped;
    }
}, 60_000);
