import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import { SafeJSON } from "@genesiscz/utils/json";
import { projectPathFor, readProject } from "@genesiscz/utils/recording-editor/project";
import { readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { addClip } from "../add";
import { saveChannels } from "../channels";
import { readClip } from "../clip";
import { exportsOf } from "../clip-exports";
import { editMarks } from "../clip-state";
import { ensureWords } from "../clip-words";
import { exportClip } from "../export-clip";
import { factsOf, readFacts } from "../facts";
import { isUpright } from "../preview";
import { readProposals } from "../proposals";
import { previewPost } from "../publishers/post-preview";
import { CHANNEL_ID, fakePosting, type TestPosting } from "../publishers/test-posting";
import { change, planTune } from "../tune";
import { buildVideo, HandEditAsks, planBuild } from "./build";
import { makeParts } from "./make";
import { type ScriptChange, setScript } from "./script";
import { sceneSound } from "./sound";
import { changeVideo, newVideo, readVideo } from "./store";
import { fakeDoor, sentence, toneFile, VOICE_ROW, yesTo } from "./test-video";
import type { StudioScene } from "./types";

let home: string;
const before = process.env.GENESIS_TOOLS_HOME;
const signal = new AbortController().signal;
/** The parts are written by the hardware encoder of a Mac. */
const here = process.platform === "darwin" && Bun.which("ffmpeg") !== null;

beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "studio-build-"));
    process.env.GENESIS_TOOLS_HOME = home;
});

afterAll(() => {
    if (before === undefined) {
        delete process.env.GENESIS_TOOLS_HOME;
    } else {
        process.env.GENESIS_TOOLS_HOME = before;
    }

    rmSync(home, { recursive: true, force: true });
});

const plain = (id: string, say: string, to: number) => {
    const { verdict: _verdict, ...scene } = sentence(id, say, {
        shots: [{ id: "a", fromWord: 0, see: { from: "drawing", drawing: "counter", values: { to, unit: "t" } } }],
    });
    return scene;
};

test.skipIf(!here)(
    "a script becomes a normal clip, and one changed sentence makes one voice and one picture",
    async () => {
        const { id, revision } = await newVideo({ series: "science", question: "Why?" });
        const door = fakeDoor(join(home, "voices"));
        const scenes = [plain("s1", "This is one.", 1), plain("s2", "This is two of them.", 2)];
        await setScript({ videoId: id, revision, change: { scenes } });
        await expect(buildVideo({ videoId: id, door })).rejects.toThrow("has no voice yet");
        await makeParts({ videoId: id, until: "voice", door, signal });
        const first = await buildVideo({ videoId: id, door });
        expect([first.drawn, first.parts, first.isNew]).toEqual([2, 2, true]);

        const clip = readClip(`studio-${id}`);
        const media = await readMediaFacts({ input: clip.movie });
        expect(Math.abs((media.durationSec ?? 0) - clip.durationSec)).toBeLessThan(0.05);
        expect(clip.source.site).toBe("file");
        const transcript = SafeJSON.parse(readFileSync(join(clip.movie, "../movie.transcript.json"), "utf8"), {
            strict: true,
        });
        // The times of the words are guesses, so the transcript has the sentences only.
        expect(
            transcript.segments.map((segment: Record<string, unknown>) => [segment.text, "words" in segment])
        ).toEqual([
            ["This is one.", false],
            ["This is two of them.", false],
        ]);
        expect(
            (
                await ensureWords({
                    movie: clip.movie,
                    durationSec: clip.durationSec,
                    language: "en",
                    captions: null,
                    transcribe: false,
                    interactive: false,
                })
            ).state
        ).toBe("present");
        const facts = readFacts(clip.movie);
        expect(facts && factsOf(facts, "word").every((word) => word.estimated)).toBe(true);
        // Nobody is asked about a camera in a picture that the Studio drew.
        expect(facts && factsOf(facts, "scene")).toMatchObject([{ camera: null, sure: 1 }]);
        expect(readProposals(clip.movie)?.proposals.find((item) => item.effect === "acting-captions")?.state).toBe(
            "accepted"
        );
        expect(readProject(projectPathFor(clip.movie)).texts?.length).toBeGreaterThan(1);
        const saved = readProject(projectPathFor(clip.movie));
        expect([saved.frame, isUpright(saved)]).toEqual([undefined, true]);
        expect((await buildVideo({ videoId: id, door })).isNew).toBe(false);

        // A mark of an older version is the mark of the Studio too, and not the hand of a person.
        const [mark, older] = editMarks(readProject(projectPathFor(clip.movie)));
        expect(older).not.toBe(mark);
        await changeVideo(id, {
            change: (video) => ({ ...video, built: video.built && { ...video.built, edit: older } }),
        });
        const asked = door.asked.length;
        await setScript({
            videoId: id,
            revision: readVideo(id).revision,
            change: { scenes: [scenes[0], plain("s2", "This is two of us.", 2)] },
        });
        await makeParts({ videoId: id, until: "voice", door, signal });
        const second = await buildVideo({ videoId: id, door });
        expect([door.asked.length - asked, second.drawn, second.isNew]).toEqual([1, 0, true]);
        expect(second.video.built?.edit).toBe(editMarks(readProject(projectPathFor(clip.movie)))[0]);
        await setScript({
            videoId: id,
            revision: readVideo(id).revision,
            change: { scenes: [scenes[0], plain("s2", "This is two of us.", 3)] },
        });
        expect((await buildVideo({ videoId: id, door })).drawn).toBe(1);
        expect(existsSync(clip.movie)).toBe(true);
    },
    60_000
);

test.skipIf(!here)(
    "what a person changed in the edit moves with its sentence, and he is asked before",
    async () => {
        const { id, revision } = await newVideo({ series: "science", question: "By hand?" });
        const door = fakeDoor(join(home, "hand"));
        const scenes = [
            plain("s1", "This is one.", 1),
            plain("s2", "This is two of them.", 2),
            plain("s3", "And three.", 3),
        ];
        const write = async (first: string) => {
            const now = readVideo(id).revision;
            await setScript({
                videoId: id,
                revision: now,
                change: { scenes: [plain("s1", first, 1), ...scenes.slice(1)] },
            });
            await makeParts({ videoId: id, until: "voice", door, signal });
        };
        await setScript({ videoId: id, revision, change: { scenes } });
        await makeParts({ videoId: id, until: "voice", door, signal });
        const { clip, video } = await buildVideo({ videoId: id, door });
        const [one, two] = video.built?.scenes ?? [];
        const secondAt = (two?.fromUs ?? 0) / 1e6;
        await applyEdit(clip.movie, [
            { op: "zoom", from: secondAt + 0.2, to: secondAt + 0.8, scale: 1.3 },
            { op: "text", from: 0.1, to: 0.6, text: "look here", x: 0.5, y: 0.2 },
        ]);
        const captions = readProposals(clip.movie)?.proposals.find((item) => item.effect === "acting-captions");
        const lines = captions?.values?.lines;
        const corrected = Array.isArray(lines)
            ? lines.map((line, index) => (index === 1 ? { ...line, text: "two, by hand" } : line))
            : [];
        await change(clip.movie, (state) => planTune(state, captions?.id ?? "", { lines: corrected }));

        await write("This is one and it is a good deal longer now.");
        const { ask } = await planBuild({ videoId: id, door });
        expect(ask?.movedSec).toBeGreaterThan(0.5);
        expect(ask?.touched).toEqual(['the text "look here"']);
        expect(ask?.lost).toEqual([]);
        await expect(buildVideo({ videoId: id, door })).rejects.toBeInstanceOf(HandEditAsks);
        const stale = buildVideo({ videoId: id, door, confirmed: true, reviewed: "another question" });
        await expect(stale).rejects.toBeInstanceOf(HandEditAsks);
        const { reviewed } = await planBuild({ videoId: id, door });
        const built = await buildVideo({ videoId: id, door, confirmed: true, reviewed });
        const moved = ((built.video.built?.scenes[1]?.fromUs ?? 0) - (two?.fromUs ?? 0)) / 1e6;
        const edit = readProject(projectPathFor(clip.movie));
        const zoomAt = (edit.zooms[0]?.startUs ?? 0) / 1e6;
        expect(zoomAt).toBeCloseTo(secondAt + 0.2 + moved, 2);
        expect(edit.texts?.map((text) => text.text)).toContain("two, by hand");
        expect(edit.texts?.map((text) => text.text)).toContain("look here");
        expect(edit.texts?.map((text) => text.text)).not.toContain("This is one.");
        expect(one?.id).toBe("s1");

        // It is his edit from now on: the next build asks again and never writes a fresh one over it.
        await write("This is one.");
        expect((await planBuild({ videoId: id, door })).ask?.question).toContain("The end moves by -");
    },
    60_000
);

test.skipIf(!here)("a word that an engine names before the voice is heard still stands in the sentence", async () => {
    const path = toneFile(join(home, "early.wav"), 1);
    const words = [
        { word: "A", start: 0, end: 0.05 },
        { word: "cloud.", start: 0.05, end: 5 },
    ];
    const {
        words: heard,
        seconds,
        exact,
    } = await sceneSound({
        scene: sentence("s1", "A cloud."),
        language: "en",
        path,
        words,
    });
    expect(exact).toBe(true);
    expect(heard.map(({ start, end }) => [start, end])).toEqual([
        [0, 0],
        [0, seconds],
    ]);
});

describe.skipIf(!here)("the file that goes out", () => {
    const paid = mediaOffers().find(({ provider }) => provider === "elevenlabs");
    const signal = new AbortController().signal;
    let posting: TestPosting;
    let door: ReturnType<typeof fakeDoor>;
    let id: string;

    /** The renderer of the app: here it gives the movie as it is, with some bytes of its own. */
    const renderExport = async (argv: string[]) => {
        const out = argv.find((item) => item.endsWith(".mp4")) ?? "";
        copyFileSync(readClip(`studio-${id}`).movie, out);
        return { code: 0, stdout: '{"ok":true}', stderr: "" };
    };
    const exported = () => exportClip({ clip: readClip(`studio-${id}`), deps: { renderExport }, signal });
    const set = (change: ScriptChange) => setScript({ videoId: id, revision: readVideo(id).revision, change });
    const one = (more: Partial<StudioScene> = {}) => ({ ...plain("s1", "This is one.", 1), ...more });
    const write = async (change: ScriptChange) => {
        await set(change);
        await makeParts({ videoId: id, until: "voice", door, signal });
        await buildVideo({ videoId: id, door });
        await yesTo(id, "s1");
    };
    const look = async () => {
        const asked = { clipId: `studio-${id}`, channelId: CHANNEL_ID, platform: "facebook" as const };
        const { preview } = await previewPost(posting.deps, asked, signal);
        return preview.findings.filter(({ rule }) => rule === "studio").map(({ message }) => message);
    };
    const mac = { accountId: "this-mac", provider: "macos", model: "system", name: "Daniel" };
    const bought = { accountId: "this-mac", provider: "elevenlabs", model: paid?.model ?? "", name: "v1" };

    beforeEach(async () => {
        posting = fakePosting();
        const accounts = [{ platform: "facebook" as const, url: "https://example.com/mixed" }];
        saveChannels({
            version: 1,
            channels: [{ id: CHANNEL_ID, name: "Mixed one", scope: { kind: "mixed" }, accounts }],
            publications: [],
        });
        ({ id } = await newVideo({ series: "science", question: "What goes out?", id: `out-${Date.now()}` }));
        door = fakeDoor(join(home, id), [VOICE_ROW, ...(paid ? [paid] : [])]);
    });
    afterEach(() => posting.sites.stop());

    test("an export with the voice of this Mac stays one after the voice was changed and built", async () => {
        await write({ scenes: [one()], voice: mac });
        await exported();
        expect(await look()).toEqual([expect.stringContaining("forbids to publish")]);
        await write({ voice: bought });
        expect(await look()).toEqual([
            expect.stringContaining("exported from an older build"),
            expect.stringContaining("forbids to publish"),
        ]);
        await exported();
        expect(await look()).toEqual([]);

        // The same file as a clip of his own is still a movie of the Studio, with its label.
        const copy = join(home, "copy.mp4");
        copyFileSync(exportsOf(`studio-${id}`)[0] ?? "", copy);
        const added = await addClip({ input: copy, transcribe: false });
        expect(added.clip.origin).toEqual({ kind: "studio", video: id });

        // Somebody writes something else into the edit: the yes was for the script, so the person hears of it.
        const [first] = exportsOf(`studio-${id}`);
        await applyEdit(readClip(`studio-${id}`).movie, [
            { op: "text", from: 0.1, to: 0.6, text: "5000 t", x: 0.5, y: 0.2 },
        ]);
        renameSync(first ?? "", join(home, "before-the-edit.mp4"));
        await exported();
        expect(await look()).toEqual([expect.stringContaining("Nobody has said yes to what is in the movie")]);

        toneFile(exportsOf(`studio-${id}`)[0] ?? "", 1);
        expect(await look()).toEqual([expect.stringContaining("This file is a changed copy of the video")]);
    }, 60_000);

    test("a movie that says or shows something else than the script of now is stopped, also after an undo", async () => {
        await write({ scenes: [one()], voice: bought });
        await exported();
        expect(await look()).toEqual([]);
        const changes = [{ sayAs: "This is five thousand." }, { shots: plain("s1", "This is one.", 5000).shots }];

        for (const change of changes) {
            await write({ scenes: [one(change)] });
            await exported();
            await set({ scenes: [one()] });
            await yesTo(id, "s1");
            expect(await look()).toContain("The script changed since the movie was built. Build it again.");
        }
    }, 60_000);

    test("a build that was cut off leaves no movie: nobody exports or posts it, and the next build makes it anew", async () => {
        await write({ scenes: [one()], voice: bought });
        await exported();
        const { movie } = readClip(`studio-${id}`);
        const before = readFileSync(movie);
        await set({ scenes: [one({ sayAs: "This is nine hundred and more." })] });
        await makeParts({ videoId: id, until: "voice", door, signal });
        // It dies between the new movie and the words of it.
        const words = join(movie, "../movie.transcript.json");
        renameSync(words, `${words}.old`);
        mkdirSync(words);
        await expect(buildVideo({ videoId: id, door })).rejects.toThrow();
        rmdirSync(words);
        expect(readFileSync(movie).equals(before)).toBe(false);

        await set({ scenes: [one()] });
        expect(await look()).toEqual([expect.stringContaining("was cut off")]);
        await expect(exported()).rejects.toThrow("Build it again");
        const again = await buildVideo({ videoId: id, door });
        expect(again.isNew).toBe(true);
        expect(await look()).toEqual([]);
    }, 60_000);

    test("an own recording that became another file is not built", async () => {
        await write({ scenes: [one()], voice: bought });
        const [order] = door.list;
        toneFile(order?.file?.path ?? "", 2);
        await set({ scenes: [one({ shots: plain("s1", "This is one.", 7).shots })] });
        await expect(buildVideo({ videoId: id, door })).rejects.toThrow("is not the file any more");
    }, 60_000);
});
