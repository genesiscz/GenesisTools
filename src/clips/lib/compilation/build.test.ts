import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { env } from "@genesiscz/utils/env";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import {
    type EditProject,
    outputDurationUs,
    projectPathFor,
    readProject,
    textNoteSchema,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { setCaptions } from "../caption-choice";
import { readClip, saveClip } from "../clip";
import { exportsOf, hasFreshExport } from "../clip-exports";
import { portraitFrame } from "../effects/portrait";
import { saveFacts } from "../facts";
import { clipDir, clipsDir } from "../paths";
import { planPreview } from "../preview";
import { compilationHandlers } from "../service/areas/compilation/handlers";
import { compilationMethods } from "../service/areas/compilation/protocol";
import { itemHandlers } from "../service/item-handlers";
import { JobStore } from "../service/job-store";
import { JobQueue } from "../service/jobs";
import { quietMac } from "../service/test-service";
import { readyToPaint } from "../studio/paint/canvas";
import { factsWith, speech } from "../test-facts";
import { WorkAsks, type WorkQuestion } from "./ask";
import { type BuildRequest, buildCompilation, masterOf, movieOf, nearestFirst, settled } from "./build";
import { cardStill } from "./card-still";
import { clipMovie } from "./clip-movie";
import { changeCompilation, startCompilation, undoCompilation } from "./edit-plan";
import { exportCompilation } from "./export";
import { deriveFace, type HomeEdit } from "./faces";
import { planParts } from "./parts";
import { newCompilation, noteBuilt, readCompilation } from "./store";
import { largestStep, RATE, shareOf, soundOf } from "./test-tones";
import { compilationDetail, compilationList } from "./view";

let home: string;
const here = Bun.which("ffmpeg") !== null;
const signal = new AbortController().signal;
/** Each clip has a tone of its own, so the sound says which clip plays. */
const CLIPS = {
    ...{ a: { sec: 3, pitch: 220, steps: 19_200 }, b: { sec: 2, pitch: 440, steps: 90_000 } },
    c: { sec: 2.5, pitch: 880, steps: 15_360 },
} as const;
type Name = keyof typeof CLIPS;

const argOf = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1] ?? "";
const rendered: Array<{ edit: EditProject; size: string; out: string }> = [];

/** The fake files that were made already. Only their length and their tone matter. */
const drawn = new Map<string, string>();
/** With it the tone is as loud as the parts are wished, so no test waits for another encoding. */
const LOUD_DB = 4.75;

/** Draws nothing and plays the tone of the clip, as long as the edit plays. */
async function fakeRender(argv: string[]) {
    const [path, out, size] = ["--export", "--out", "--size"].map((flag) => argOf(argv, flag));
    const edit = readProject(path);
    rendered.push({ edit, size, out });
    const frames = Math.round((outputDurationUs(edit) / 1e6) * 30);
    const name = Object.keys(CLIPS).find((id) => edit.source.video.includes(`/clip-${id}/`)) as Name | undefined;
    const pitch = name ? CLIPS[name].pitch : 100;
    const same = drawn.get(`${pitch} ${frames}`) ?? join(home, `${pitch}-${frames}.mp4`);

    if (!existsSync(same)) {
        const sound = `sine=frequency=${pitch}:sample_rate=${RATE}:duration=${frames / 30},volume=${LOUD_DB}dB`;
        await runVideoCommand({
            command: [
                ..."ffmpeg -v error -nostdin -y -f lavfi -i".split(" "),
                `color=c=blue:s=64x36:r=30:d=${frames / 30}`,
                ...["-f", "lavfi", "-i", sound, "-frames:v", String(frames)],
                ..."-c:v mpeg4 -c:a aac -ac 2 -shortest".split(" "),
                // As the real one, which counts in the steps of the source.
                ...["-video_track_timescale", String(name ? CLIPS[name].steps : 90_000)],
                same,
            ],
        });
        drawn.set(`${pitch} ${frames}`, same);
    }

    copyFileSync(same, out);
    return { code: 0, stdout: '{"ok":true}', stderr: "" };
}
const deps = { renderExport: fakeRender };
const build = (id: string, more: Partial<Pick<BuildRequest, "quality" | "confirmed" | "approved">> = {}) =>
    buildCompilation({ id, quality: "draft", deps, signal, ...more });

function makeClip(name: Name): void {
    const id = `clip-${name}`;
    const { sec } = CLIPS[name];
    const movie = join(clipDir(id), "movie.mp4");
    mkdirSync(clipDir(id), { recursive: true });
    Bun.write(movie, `movie ${name}`);
    const source = { video: movie, durationUs: sec * 1e6, width: 1920, height: 1080 };
    const { op: _op, ...frame } = portraitFrame();
    writeProject(projectPathFor(movie), { ...wholeProject(source), frame: { ...frame, shadow: false } } as EditProject);
    saveClip({
        ...{ version: 1, id, title: `Clip ${name}`, streamer: "streamer-a", language: "en", movie, durationSec: sec },
        source: { site: "file", url: null, fromSec: 0, toSec: sec, chat: null },
        ...{ candidateId: null, createdAt: "2026-01-01T00:00:00Z", origin: { kind: "file" } },
    });
}

beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "compilation-build-"));
    env.testing.set("GENESIS_TOOLS_HOME", home);
    (Object.keys(CLIPS) as Name[]).forEach(makeClip);
    await Bun.sleep(0);
});

beforeEach(() => {
    rendered.length = 0;
});

afterAll(() => {
    env.testing.unset("GENESIS_TOOLS_HOME");
    rmSync(home, { recursive: true, force: true });
});

const ids = ["clip-a", "clip-b", "clip-c"];
const loadedPicture = async (path: string) => (await readyToPaint()).loadImage(path);
const master = (id: string) => {
    const path = masterOf(settled(id))?.path;

    if (!path) {
        throw new Error("nothing is built");
    }

    return { path, edit: readProject(path) };
};
/** What a person does in the editor: another program writes the edit file. */
const byHand = (id: string, change: (edit: EditProject) => EditProject) => {
    const { path, edit } = master(id);
    writeProject(path, change(edit), "editor");
};
const free = (text: string, startSec: number, endSec: number) => (edit: EditProject) => ({
    ...edit,
    texts: [
        ...(edit.texts ?? []),
        textNoteSchema.parse({ id: `t-${text}`, text, startUs: startSec * 1e6, endUs: endSec * 1e6 }),
    ],
});
const placeOf = (id: string, text: string) => {
    const found = master(id).edit.texts?.find((item) => item.text === text);
    return found ? [found.startUs / 1e6, found.endUs / 1e6] : null;
};

/** Each build starts some programs, and a busy Mac needs more than 5 s for them. */
setDefaultTimeout(60_000);

describe.skipIf(!here)("the build of a compilation", () => {
    test("renders each clip once, joins them without a hole in the sound, and a second build renders nothing", async () => {
        const { id } = newCompilation({ title: "First", format: "16x9", clipIds: ids });
        const first = await build(id);
        expect(first).toMatchObject({ clipId: "compilation-first", seconds: 7.5, reused: [] });
        expect(rendered.map(({ size }) => size)).toEqual(["960x540", "960x540", "960x540"]);
        // Each clip stands alone and in the shape of the video.
        expect(rendered.map(({ edit }) => edit.frame?.aspect)).toEqual(["16:9", "16:9", "16:9"]);

        const { edit } = master(id);
        expect(outputDurationUs(edit)).toBe(7.5e6);
        expect(edit.source).toMatchObject({ video: movieOf(id, "draft"), width: 960, height: 540 });
        expect(readClip(first.clipId)).toMatchObject({
            ...{ movie: movieOf(id, "draft"), durationSec: 7.5, streamer: "streamer-a", title: "First" },
            origin: { kind: "compilation", compilation: id },
        });

        // The picture goes on evenly over every join, although the sources count in different steps.
        const probe = "ffprobe -v error -select_streams v -show_entries packet=pts_time -of csv=p=0".split(" ");
        const times = (await runVideoCommand({ command: [...probe, first.movie] })).trim().split("\n").map(Number);
        const gaps = times.sort((one, other) => one - other).map((time, index) => time - (times[index - 1] ?? time));
        expect([times.length, Math.max(...gaps) < 0.04, times.at(-1)]).toEqual([
            225,
            true,
            expect.closeTo(224 / 30, 2),
        ]);

        const sound = await soundOf(first.movie);
        expect(Math.abs(sound.length / RATE - 7.5)).toBeLessThan(0.03);

        for (const [atSec, before, after] of [
            [3, 220, 440],
            [5, 440, 880],
        ]) {
            // 20 ms before and after the join only the one clip and only the other one is heard, and both are there.
            expect(shareOf(sound, atSec - 0.02, before)).toBeGreaterThan(0.8);
            expect(shareOf(sound, atSec + 0.01, after)).toBeGreaterThan(0.8);
            const [from, to] = [Math.round((atSec - 0.02) * RATE), Math.round((atSec + 0.02) * RATE)];
            expect(largestStep(sound, from, to)).toBeLessThanOrEqual(largestStep(sound, to, to + RATE / 10) * 1.3);
        }

        rendered.length = 0;
        const again = await build(id);
        expect([rendered.length, again.rendered, again.reused.length]).toEqual([0, [], 3]);
        expect(master(id).edit.revision).toBe(edit.revision);
        expect(readdirSync(join(movieOf(id, "draft"), "..")).filter((name) => /new|join|part-/.test(name))).toEqual([]);
    });

    test("a changed clip renders one part, a new order renders none, and what a person put on a picture stays on it", async () => {
        const { id, entries } = newCompilation({ title: "Second", format: "16x9", clipIds: ids });
        const [a, b, c] = entries.map((entry) => entry.id);
        await changeCompilation(id, { op: "trim", entry: a, trim: { fromSec: 0, toSec: 1 } });
        await build(id);
        byHand(id, free("Look here", 3.2, 4));
        rendered.length = 0;

        // The clip before it grows by 2 s.
        await changeCompilation(id, { op: "trim", entry: a, trim: null });
        expect(placeOf(id, "Look here")).toEqual([3.2, 4]);
        const grown = await build(id);
        expect([grown.rendered, rendered.length]).toEqual([[a], 1]);
        expect(placeOf(id, "Look here")).toEqual([5.2, 6]);

        rendered.length = 0;
        await changeCompilation(id, { op: "move", entry: c, to: 0 });
        await build(id);
        expect(rendered).toHaveLength(0);
        expect(placeOf(id, "Look here")).toEqual([0.2, 1]);
        expect(master(id).edit.markers?.map(({ label }) => label)).toEqual(["Clip c", "Clip a", "Clip b"]);

        await changeCompilation(id, { op: "remove", entry: c });
        const lost = await build(id).catch((error: unknown) => error);
        expect(lost).toBeInstanceOf(WorkAsks);
        expect(lost).toMatchObject({ message: "This is lost: the text “Look here”." });
        expect(placeOf(id, "Look here")).toEqual([0.2, 1]);
        await build(id, { confirmed: true });
        expect(placeOf(id, "Look here")).toBeNull();
        expect(outputDurationUs(master(id).edit)).toBe(5e6);
        expect(b).not.toBe(c);
    });

    test("a yes over the socket goes with the lists that were on the screen", async () => {
        const { id, entries } = newCompilation({ title: "Screen", format: "16x9", clipIds: ids });
        const [a] = entries.map((entry) => entry.id);
        await build(id);
        byHand(id, free("Seen", 0.2, 1));
        await changeCompilation(id, { op: "remove", entry: a });
        const jobs = new JobQueue({ store: new JobStore(clipsDir("jobs")), mac: quietMac.read });
        const handlers = compilationHandlers({
            ...{ jobs, renderMovie: fakeRender, changed: () => undefined },
            renderStill: async () => ({ width: 640, height: 360 }),
        });
        const press = (more: object) =>
            (handlers["compilation.build"] as (params: object, context: object) => Promise<WorkQuestion>)(
                { id, quality: "draft", ...more },
                { signal, by: () => ({ kind: "person" as const, name: null, session: null }) }
            );
        const asked = await press({});
        expect(asked).toMatchObject({ status: "confirm" });
        expect(await press({ confirmed: true })).toMatchObject({ status: "confirm" });
        expect(await press({ confirmed: true, seen: { lost: [], touched: [] } })).toMatchObject({ status: "confirm" });
        const seen = { lost: asked.lost, touched: asked.touched };
        expect(await press({ confirmed: true, seen })).toMatchObject({ status: "started" });
        jobs.close();
    });

    test("a yes counts only for what the person saw, not for what they did while the parts were rendered", async () => {
        const { id, entries } = newCompilation({ title: "Yes", format: "16x9", clipIds: ids });
        const [a, , c] = entries.map((entry) => entry.id);
        await build(id);
        byHand(id, free("Seen", 5.2, 6));
        await changeCompilation(id, { op: "remove", entry: c });
        await changeCompilation(id, { op: "trim", entry: a, trim: { fromSec: 0, toSec: 1 } });

        const nothingSeen = build(id, { confirmed: true, approved: { lost: [], touched: [] } });
        await expect(nothingSeen).rejects.toBeInstanceOf(WorkAsks);

        const meanwhile = async (argv: string[]) => {
            byHand(id, free("Late", 5.4, 6.4));
            return fakeRender(argv);
        };
        const request = { id, quality: "draft" as const, deps: { renderExport: meanwhile }, signal, confirmed: true };
        await expect(buildCompilation(request)).rejects.toBeInstanceOf(WorkAsks);
        expect(placeOf(id, "Seen")).toEqual([5.2, 6]);
        expect(placeOf(id, "Late")).toEqual([5.4, 6.4]);
    });

    test("the list and the page say the same of a video whose clip was changed after its build", async () => {
        const { id } = newCompilation({ title: "Both", format: "16x9", clipIds: ids });
        await build(id);
        const states = async () => [
            (await compilationList()).find((row) => row.id === id)?.state,
            (await compilationDetail(id)).state,
        ];
        expect(await states()).toEqual(["ready", "ready"]);

        const path = projectPathFor(readClip(ids[0]).movie);
        const edit = readProject(path);
        writeProject(path, { ...edit, clips: [{ id: "p", fromUs: 0, toUs: 1e6, speed: 1 }] }, "editor");
        try {
            expect(await states()).toEqual(["stale", "stale"]);
        } finally {
            // The clips are shared by every test below.
            writeProject(path, { ...edit, revision: readProject(path).revision }, "editor");
        }
    });

    test("the movie of a clip in the shape of the video is its part, and a trimmed one is drawn once more", async () => {
        const { id, entries } = newCompilation({ title: "Shape", format: "16x9", clipIds: ids });
        const [a] = entries.map((entry) => entry.id);
        await build(id);
        rendered.length = 0;
        const whole = () => clipMovie({ id, entry: a, render: fakeRender, signal });
        expect(await whole()).toMatchObject({ seconds: CLIPS.a.sec });
        expect(rendered).toHaveLength(0);

        await changeCompilation(id, { op: "trim", entry: a, trim: { fromSec: 0, toSec: 1 } });
        const made = await whole();
        expect(existsSync(made.path)).toBe(true);
        expect(rendered).toHaveLength(0);
    });

    test("a card can be seen before a build, and only a change of it is drawn again", async () => {
        const { id } = newCompilation({ title: "Cards", format: "16x9", clipIds: ids });
        const still = (width = 320) => cardStill({ id, card: "intro", width });
        await expect(still()).rejects.toThrow("no intro");
        await changeCompilation(id, { op: "intro", intro: { title: "Hello", seconds: 2 } });
        const { path } = await still();
        const drawnAt = statSync(path).mtimeMs;
        const { width, height } = await loadedPicture(path);
        expect([width, height]).toEqual([320, 180]);
        expect(await still()).toEqual({ path });
        expect(statSync(path).mtimeMs).toBe(drawnAt);
        const look = { color: "#FFC93C" };
        await changeCompilation(id, { op: "intro", intro: { title: "Hello", seconds: 2, look } });
        expect((await still()).path).not.toBe(path);
        expect(rendered).toHaveLength(0);
    });

    test("another colour of the intro makes another preview of the whole video", async () => {
        const { id } = newCompilation({ title: "Coloured", format: "1x1", clipIds: ids });
        const intro = { title: "Hello", seconds: 2 };
        await changeCompilation(id, { op: "intro", intro });
        const { clipId } = await build(id);
        const key = async () => (await planPreview(readClip(clipId))).key;
        const first = await key();
        expect(await key()).toBe(first);
        await changeCompilation(id, { op: "intro", intro: { ...intro, look: { color: "#FFC93C" } } });
        await build(id);
        expect(await key()).not.toBe(first);
    });

    test("a note shows at once and a card renders only itself, and the editor's own Undo takes that back", async () => {
        const { id, entries } = newCompilation({ title: "Third", format: "9x16", clipIds: ids });
        await build(id);
        rendered.length = 0;
        const { movie } = readClip("compilation-third");
        const before = master(id).edit;
        await changeCompilation(id, {
            op: "note",
            entry: entries[1].id,
            note: { style: "strip", lines: ["Part {number}"] },
        });
        await changeCompilation(id, { op: "intro", intro: { title: "Hello", seconds: 2 } });
        expect(master(id).edit.texts?.map(({ text, look }) => [text, look])).toEqual([
            ...[
                ["streamer-a\nClip a", "bar-plate"],
                ["Part 2", "strip"],
                ["streamer-a\nClip c", "bar-plate"],
            ],
        ]);
        expect(rendered).toHaveLength(0);
        // The card is a piece of the movie, so it is there from the next build on.
        expect(await compilationDetail(id)).toMatchObject({
            ...{ state: "stale", durationSec: 9.5, undo: "Intro", byHand: [] },
            toRender: { draft: { parts: 0 }, full: { parts: 3, seconds: 7.5 } },
        });
        expect(await build(id)).toMatchObject({ rendered: [], seconds: 9.5 });
        expect(rendered.map(({ edit }) => outputDurationUs(edit))).toEqual([2e6]);
        expect(master(id).edit.clips.map((piece) => piece.id)).toEqual([
            ...["plan-card-intro", ...entries.map((entry) => `plan-${entry.id}`)],
        ]);
        const { chapters, entries: cells } = await compilationDetail(id);
        expect(cells.map(({ startsSec }) => startsSec)).toEqual([2, 5, 7]);
        expect(chapters.why).not.toBeNull();

        // Another shape needs another movie, so the edit keeps the one of the movie that is there.
        await changeCompilation(id, { op: "format", format: "16x9" });
        expect(master(id).edit).toMatchObject({ source: { width: 540, height: 960 }, frame: { aspect: "9:16" } });
        expect(await compilationDetail(id)).toMatchObject({ state: "stale", toRender: { draft: { parts: 3 } } });
        await undoCompilation(id);
        expect((await compilationDetail(id)).state).toBe("ready");
        // The list says what stands on the disk the same way as the page of the video: a draft is not finished.
        expect((await compilationList())[0].made).toEqual((await compilationDetail(id)).made);
        expect((await compilationList())[0].made.kind).toBe("draft");

        await undoCompilation(id);
        expect((await compilationDetail(id)).state).toBe("stale");
        await build(id);
        await undoCompilation(id);
        expect(master(id).edit.texts).toEqual(before.texts);

        // An edit of the editor on top of it, so its own steps go on.
        await applyEdit(movie, [{ op: "setText", id: `plan-note-${entries[0].id}`, x: 0.6 }]);
        const detail = await compilationDetail(id);
        expect(detail.entries.map(({ shows }) => shows.note.byHand)).toEqual([true, false, false]);
        const { items } = await itemHandlers({
            clipOf: readClip,
            detail: () => Promise.reject(new Error("not asked")),
            changed: () => undefined,
        })["item.list"]({ clipId: "compilation-third" });
        // The join of the second clip has the name that both sides give it.
        const makers = new Map(items.map((item) => [item.id, item.by.who]));
        expect(makers.get(`plan-note-${entries[0].id}`)).toBe("you");
        expect(makers.get(`plan-note-${entries[1].id}`)).toBe("plan");
        expect(makers.get(`join-plan-${entries[1].id}`)).toBe("plan");
        expect(detail.byHand).toEqual([
            { item: `plan-note-${entries[0].id}`, entry: entries[0].id, say: "The note of Clip a" },
        ]);
    });

    test("the finished file takes the edit of the draft and leaves it as it is", async () => {
        const { id } = newCompilation({ title: "Fourth", format: "1x1", clipIds: ids });
        await build(id);
        byHand(id, free("Mine", 1, 2));
        const draft = master(id);
        rendered.length = 0;
        const { path, clipId } = await exportCompilation({ id, deps, signal });
        expect(rendered.map(({ size }) => size)).toEqual(["1080x1080", "1080x1080", "1080x1080", "1080x1080"]);
        const marks = await runVideoCommand({
            command: [..."ffprobe -v error -show_entries chapter_tags=title -of csv=p=0".split(" "), path],
        });
        expect(marks.trim().split("\n")).toEqual(["Clip a", "Clip b", "Clip c"]);
        const whole = rendered.at(-1)?.edit;
        expect(whole?.source.video).toBe(movieOf(id, "full"));
        expect(whole?.texts?.some(({ text }) => text === "Mine")).toBe(true);
        expect(whole?.texts).toHaveLength(4);
        expect(exportsOf(clipId)).toEqual([path]);
        expect(master(id)).toEqual(draft);
        expect(readClip(clipId).movie).toBe(movieOf(id, "draft"));

        // A post takes the newest file only while nothing in it changed since.
        expect(hasFreshExport(readClip(clipId))).toBe(true);
        const clip = projectPathFor(readClip("clip-b").movie);
        const changed = new Date(Date.now() + 5_000);
        utimesSync(clip, changed, changed);
        expect(hasFreshExport(readClip(clipId))).toBe(false);
        expect(() => startCompilation({ format: "16x9", clipIds: ["clip-a", clipId] })).toThrow(
            "Add its clips instead"
        );
    });

    test("a finish renews an older draft, so the editor and the cards show the finished video", async () => {
        const { id, entries } = newCompilation({ title: "Renewed", format: "1x1", clipIds: ids });
        const { clipId } = await build(id);
        await changeCompilation(id, { op: "remove", entry: entries[2].id });
        await exportCompilation({ id, deps, signal });
        const sec = outputDurationUs(master(id).edit) / 1e6;
        expect(master(id).edit.markers?.map(({ label }) => label)).toEqual(["Clip a", "Clip b"]);
        expect([readClip(clipId).movie, Math.round(readClip(clipId).durationSec)]).toEqual([
            movieOf(id, "draft"),
            Math.round(sec),
        ]);
    });

    test("without a draft the edit lies on the full movie, and it goes over to the draft", async () => {
        const { id } = newCompilation({ title: "Fifth", format: "16x9", clipIds: ids });
        const { clipId } = await build(id, { quality: "full" });
        expect(readClip(clipId).movie).toBe(movieOf(id, "full"));
        byHand(id, free("Mine", 1, 2));
        await build(id);
        expect(readClip(clipId).movie).toBe(movieOf(id, "draft"));
        expect(placeOf(id, "Mine")).toEqual([1, 2]);
    });

    test("a build that was cut off between two files loses nothing and moves nothing twice", async () => {
        const { id, entries } = newCompilation({ title: "Sixth", format: "16x9", clipIds: ids });
        await build(id);
        byHand(id, free("Mine", 4, 5));
        const { draft } = readCompilation(id).built;
        await changeCompilation(id, { op: "move", entry: entries[1].id, to: 0 });
        await build(id);
        expect(placeOf(id, "Mine")).toEqual([1, 2]);
        const now = readCompilation(id).built.draft;

        if (!draft || !now) {
            throw new Error("nothing is built");
        }

        const { revision } = master(id).edit;
        // Killed after the edit was written and before the record: the edit has the places of the new movie.
        noteBuilt(id, () => ({ built: { draft }, writing: { quality: "draft", revision, built: now } }));
        await build(id);
        expect(placeOf(id, "Mine")).toEqual([1, 2]);
        // Killed before the edit was written: it still has the places of the record.
        noteBuilt(id, () => ({ writing: { quality: "draft", revision: revision + 9, built: draft } }));
        await build(id);
        expect(placeOf(id, "Mine")).toEqual([1, 2]);
        expect(readCompilation(id).writing).toBeNull();
    });

    test("the service answers what the protocol says", async () => {
        const jobs = new JobQueue({
            store: new JobStore(clipsDir("jobs")),
            mac: quietMac.read,
            onChange: () => undefined,
        });
        const told: string[] = [];
        const handlers = compilationHandlers({
            ...{ jobs, renderMovie: fakeRender, changed: ({ what, id }) => told.push(`${what} ${id}`) },
            renderStill: async ({ out }) => {
                await Bun.write(out, "picture");
                return { width: 640, height: 360 };
            },
        });
        const by = () => ({ kind: "person" as const, name: null, session: null });
        const call = async (name: keyof typeof handlers, params: object) => {
            const method = compilationMethods.find((item) => item.name === name);
            const answer = await (handlers[name] as (params: object, context: object) => unknown)(params, {
                signal,
                by,
            });
            expect({ name, error: method?.result.safeParse(answer).error?.message }).toEqual({
                name,
                error: undefined,
            });
            return answer as Record<string, never>;
        };
        await expect(call("compilation.new", { format: "16x9", clipIds: ["gone"] })).rejects.toThrow("No clip gone");
        const made = await call("compilation.new", { title: "Seventh", format: "16x9", clipIds: ids });
        expect(made).toMatchObject({ state: "plan", durationSec: 7.5, undo: null });
        const id = "seventh";
        await expect(call("compilation.still", { id, atSec: 1 })).rejects.toThrow("Build it first");
        expect(await call("compilation.build", { id, quality: "draft" })).toMatchObject({ status: "started" });
        const { entries } = readCompilation(id);
        await call("compilation.set", { id, change: { op: "defaults", transition: { look: "whip" } } });
        await call("compilation.undo", { id });
        await call("compilation.redo", { id });
        expect(await call("compilation.face", { id, entry: entries[0].id })).toMatchObject({ face: "derived" });
        expect(await call("compilation.chapters", { id })).toMatchObject({ chapters: [] });
        expect(await call("compilation.clippers", { streamer: "streamer-a", shown: false })).toMatchObject({
            shown: false,
        });
        expect(await call("compilation.list", {})).toMatchObject({
            compilations: expect.arrayContaining([expect.objectContaining({ id, made: expect.any(Object) })]),
            formats: [{ id: "16x9" }, { id: "9x16" }, { id: "1x1" }],
        });
        expect(told).toContain("compilation seventh");
        jobs.close();
    });
});

describe("the order in which the parts are drawn", () => {
    const plans = ["a", "b", "c", "d", "e"].map((id) => ({ entry: { id } }));
    const drawn = (front?: string) => nearestFirst(plans, front).map(({ entry }) => entry.id);

    test("is the order of the video without an entry in front, and also for one that is gone", () => {
        expect(drawn()).toEqual(["a", "b", "c", "d", "e"]);
        expect(drawn("zz")).toEqual(["a", "b", "c", "d", "e"]);
    });

    test("starts at the entry in front and goes to what lies nearest", () => {
        expect(drawn("d")).toEqual(["d", "c", "e", "b", "a"]);
    });
});

describe("a clip in another shape", () => {
    const source = { video: "/c/movie.mp4", durationUs: 30e6, width: 1920, height: 1080 };
    const text = (id: string, more: object = {}) =>
        textNoteSchema.parse({
            id,
            text: id,
            startUs: 0,
            endUs: 2e6,
            x: 0.5,
            y: 0.7,
            size: 0.08,
            look: "clear",
            ...more,
        });
    const homeEdit = (change: (edit: EditProject) => EditProject = (edit) => edit): HomeEdit => ({
        captions: new Set(["caption"]),
        edit: change({
            ...wholeProject(source),
            frame: { ...(portraitFrame() as object) } as EditProject["frame"],
            zooms: [
                {
                    id: "z1",
                    startUs: 0,
                    endUs: 1e6,
                    scale: 2,
                    mode: "manual",
                    focusX: 0.5,
                    focusY: 0.5,
                    easeInMs: 1,
                    easeOutMs: 1,
                },
                {
                    id: "z2",
                    startUs: 0,
                    endUs: 1e6,
                    scale: 2,
                    mode: "manual",
                    focusX: 0.5,
                    focusY: 0.5,
                    easeInMs: 1,
                    easeOutMs: 1,
                    target: "canvas",
                },
            ],
            texts: [text("caption", { track: [{ atUs: 0, x: 0.1, y: 0.1 }] }), text("hook")],
        }),
    });

    test("keeps what belongs to its movie, and the captions stand low in the free part of the canvas", () => {
        const wide = formatNamed("16x9");
        const { edit, byHand: changed } = deriveFace(homeEdit(), null, wide);
        expect(edit.frame).toMatchObject({ aspect: "16:9", fit: "cover" });
        expect(edit.zooms.map(({ id }) => id)).toEqual(["z1"]);
        expect(edit.texts?.map(({ id }) => id)).toEqual(["caption"]);
        const [caption] = edit.texts ?? [];
        expect(caption.track).toBeUndefined();
        expect(caption.y).toBeGreaterThan(0.8);
        expect(caption.y).toBeLessThan(wide.safe.y + wide.safe.height);
        expect(changed).toEqual([]);
        // A wide picture in a square: whole, with a soft copy of it above and below.
        const square = deriveFace(homeEdit(), null, formatNamed("1x1")).edit;
        expect(square.frame).toMatchObject({ aspect: "1:1", fit: "contain" });
        expect(square.layers?.media.map(({ y }) => Math.round(y * 100))).toEqual([11, 89]);
    });

    test("follows the clip, and keeps what somebody changed in this shape", () => {
        const format = formatNamed("16x9");
        const first = deriveFace(homeEdit(), null, format);
        const cut = homeEdit((edit) => ({ ...edit, clips: [{ id: "p", fromUs: 5e6, toUs: 9e6, speed: 1 }] }));
        const his = { ...first, edit: { ...first.edit, texts: [...(first.edit.texts ?? []), text("mine")] } };
        const next = deriveFace(cut, his, format);
        expect(next.edit.clips).toHaveLength(1);
        expect(next.edit.clips[0].fromUs).toBe(5e6);
        expect(next.edit.texts?.map(({ id }) => id)).toEqual(["caption", "mine"]);
        expect(next.byHand).toEqual(["what stands on the picture"]);

        const zoomed = { ...next, edit: { ...next.edit, zooms: [] } };
        const last = deriveFace(homeEdit(), zoomed, format);
        expect(last.edit.zooms).toEqual([]);
        expect(last.edit.clips[0].fromUs).toBe(0);
        expect(last.byHand).toEqual(["the zooms", "what stands on the picture"]);
        expect(existsSync("/c/movie.mp4")).toBe(false);
    });

    test("a part that is hidden in the clip later is hidden in every shape, also where he changed the marks", () => {
        const format = formatNamed("16x9");
        const part = (id: string, x = 0.1): NonNullable<EditProject["redactions"]>[number] => ({
            id,
            startUs: 0,
            endUs: 2e6,
            x,
            y: 0.1,
            width: 0.2,
            height: 0.1,
            style: "black",
        });
        const hiding = (...redactions: Array<ReturnType<typeof part>>) => homeEdit((edit) => ({ ...edit, redactions }));
        const places = ({ edit }: { edit: EditProject }) => edit.redactions?.map(({ id, x }) => [id, x]);
        const first = deriveFace(hiding(part("a"), part("b")), null, format);
        // He moves one of them in this shape, so the marks are his from here on.
        const his = { ...first, edit: { ...first.edit, redactions: [part("a", 0.5), part("b")] } };
        const next = deriveFace(hiding(part("a", 0.2), part("b", 0.3), part("name")), his, format);
        expect(next.byHand).toEqual(["the marks and hidden parts"]);
        expect(places(next)).toEqual([
            ["a", 0.5],
            ["b", 0.3],
            ["name", 0.1],
        ]);
        // What he takes out here stays out, and a shape that was saved before this rule hides too much and never too little.
        const less = { ...next, edit: { ...next.edit, redactions: [part("a", 0.5), part("b", 0.3)] } };
        expect(places(deriveFace(hiding(part("a", 0.2), part("b", 0.3), part("name")), less, format))).toHaveLength(2);
        const { marks } = less.wrote;
        expect(places(deriveFace(hiding(part("name")), { ...less, wrote: { marks } }, format))).toHaveLength(3);
        // A part that leaves the clip leaves the shape too: the one that he did not touch, never the one that he moved.
        expect(places(deriveFace(hiding(part("name")), next, format))).toEqual([
            ["a", 0.5],
            ["name", 0.1],
        ]);
        // Without a change of his the shape simply follows.
        expect(places(deriveFace(hiding(part("name")), first, format))).toEqual([["name", 0.1]]);
    });

    test.skipIf(!here)("the first file of a video for a stricter account is its version", async () => {
        const a = readClip("clip-a").movie;
        // The word is hidden in a real sound.
        await runVideoCommand({
            command: [
                ..."ffmpeg -v error -nostdin -y -f lavfi -i color=c=blue:s=64x36:r=30:d=3 -f lavfi -i".split(" "),
                ..."sine=frequency=220:duration=3 -c:v mpeg4 -c:a aac -shortest".split(" "),
                a,
            ],
        });
        saveFacts({ ...factsWith(speech(0.3, "what the fuck was that", 0.3), 3), movie: a });
        const { id } = newCompilation({ title: "Strict", format: "16x9", clipIds: ids });
        const { path } = await exportCompilation({ id, deps, signal, atLeast: "every-app" });
        expect(path).toContain("/exports/every-app/");
        // The renderer got the edit that silences the word, not only another name for the file.
        const silenced = rendered.flatMap(({ edit }) =>
            (edit.audio.lanes ?? []).flatMap((lane) => lane.mutedRanges ?? [])
        );
        expect(silenced.length).toBeGreaterThan(0);
    });

    test("a clip that is gone starts where the last one before it that plays has ended", async () => {
        const { id } = newCompilation({ title: "Two gone", format: "9x16", clipIds: ["gone-1", "gone-2", "clip-c"] });
        const { entries } = await compilationDetail(id);
        expect(entries.map(({ startsSec }) => startsSec)).toEqual([0, 0, 0]);
    });

    test("one caption style holds for every clip with words, and captions that somebody changed stay his", async () => {
        const [a, b] = ["clip-a", "clip-b"].map((clip) => readClip(clip).movie);
        saveFacts({ ...factsWith(speech(0.3, "the bridge is out and gone", 0.4), 3), movie: a });
        saveFacts({ ...factsWith(speech(0.2, "that was my last life", 0.3), 2), movie: b });
        await setCaptions(b, { styleId: "comic" });
        const { id, entries } = newCompilation({ title: "Words", format: "16x9", clipIds: ids });
        await changeCompilation(id, { op: "defaults", captions: { style: "clear" } });
        const looks = async () => {
            const plans = await planParts(readCompilation(id));
            return plans.map(({ captions, edit }) => [captions, ...new Set(edit?.texts?.map(({ look }) => look))]);
        };
        expect(await looks()).toEqual([["in-style", "clear"], ["in-style", "clear"], ["none"]]);
        // The clip itself has what it had, and a second look finds the same part.
        expect(readProject(projectPathFor(b)).texts?.every(({ look }) => look === "comic")).toBe(true);
        const keys = async () => (await planParts(readCompilation(id))).map(({ key }) => key);
        const before = await keys();
        const now = new Date(Date.now() + 5_000);
        utimesSync(projectPathFor(a), now, now);
        expect(await keys()).toEqual(before);

        const [caption] = readProject(projectPathFor(b)).texts ?? [];
        await applyEdit(b, [{ op: "setText", id: caption.id, x: 0.3, y: 0.3 }]);
        expect((await looks())[1]).toEqual(["by-hand", "comic"]);
        const entry = entries[1].id;
        await changeCompilation(id, { op: "captions", entry, captions: { style: "clear" } });
        expect((await looks())[1]).toEqual(["in-style", "clear"]);
        await changeCompilation(id, { op: "captions", entry, captions: { style: "none" } });
        expect((await looks())[1]).toEqual(["none"]);
        await changeCompilation(id, { op: "defaults", captions: { style: "own" } });
        expect(await looks()).toEqual([["none"], ["none"], ["none"]]);
    });
});
