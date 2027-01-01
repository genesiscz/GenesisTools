import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editPathOf, readUndoJournal, writeUndoJournal } from "@app/recorder/lib/edit";
import { applyEdit } from "@app/recorder/lib/movie-client";
import { SafeJSON } from "@genesiscz/utils/json";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import {
    applyOp,
    type EditOp,
    type EditProject,
    readProject,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { type Clip, changeClip, readClip, saveClip } from "./clip";
import { editMark } from "./clip-state";
import { clockAfter, clockAfterTrim, withoutClock } from "./clock";
import { faceNow } from "./compilation/face-now";
import { settleFace } from "./compilation/face-steps";
import { readFacts, saveFacts } from "./facts";
import { type LoadLonger, loadAhead, longerPiece, readAhead, takeAhead } from "./longer-movie";
import { faceEditPath, transcriptPathFor } from "./paths";
import { cutOps, edgeOps, joinOps, piecesOf, splitOps } from "./pieces";
import { partAround } from "./preview";
import { type Proposal, readProposals, saveProposals } from "./proposals";
import { shiftedId, shiftTimes } from "./shift-times";
import { followMove, moveInto, trimClip, trimOps, trimState } from "./trim";

const whole = (seconds: number): EditProject =>
    wholeProject({ video: "movie.mp4", durationUs: seconds * 1e6, width: 1920, height: 1080 });
const applyOps = (project: EditProject, ops: readonly EditOp[]) =>
    ops.reduce((edit, op) => applyOp(edit, op, {}), project);
const kept = (project: EditProject) => project.clips.map((part) => [part.fromUs / 1e6, part.toUs / 1e6]);

describe("the part of a clip that a preview of one effect plays", () => {
    const cut = applyOps(whole(30), [{ op: "cut", from: 10, to: 16 }]);

    test("starts a second before the effect, on the clock of the movie", () => {
        expect(kept(partAround({ atSec: 5, toSec: 7 }, cut))).toEqual([[4, 8]]);
        expect(kept(partAround({ atSec: 9, toSec: 18 }, cut))).toEqual([
            [8, 10],
            [16, 19],
        ]);
    });

    test("starts after the cut that took the second before it away, and not at the start of the clip", () => {
        expect(kept(partAround({ atSec: 16.5, toSec: 18 }, cut))).toEqual([[16, 19]]);
    });

    test("is refused in words when nothing of the effect plays", () => {
        expect(() => partAround({ atSec: 12, toSec: 14 }, cut)).toThrow(
            "stands in a part that was cut out of the clip"
        );
        expect(() => partAround({ atSec: 12, toSec: 12 }, cut)).toThrow("cut out of the clip");
    });
});

describe("the ends of a clip inside its movie", () => {
    test("go in and out again, and a cut in the middle stays", () => {
        const cut = applyOps(whole(30), [{ op: "cut", from: 12, to: 14 }]);
        const shorter = applyOps(cut, trimOps(cut, { fromSec: 3, toSec: 25 }));
        expect(kept(shorter)).toEqual([
            [3, 12],
            [14, 25],
        ]);
        expect(kept(applyOps(shorter, trimOps(shorter, { fromSec: 1, toSec: 28 })))).toEqual([
            [1, 12],
            [14, 28],
        ]);
    });

    test("the same ends are no change", () => {
        expect(trimOps(whole(30), { fromSec: 0, toSec: 30 })).toEqual([]);
    });

    test("a change of speed can still be taken out by itself after the ends moved", () => {
        const speed = { id: "replay", ops: [{ op: "speed" as const, from: 10, to: 12, factor: 0.5 }] };
        const fast = applyOps(whole(30), speed.ops);
        const steps = clockAfter({ steps: [], remove: [], add: [speed as Proposal], edit: whole(30) });
        const shorter = applyOps(fast, trimOps(fast, { fromSec: 3, toSec: 25 }));
        const trimmed = clockAfterTrim(steps, fast, shorter);
        const without = applyOps(shorter, withoutClock([speed as Proposal], trimmed, shorter));
        expect(kept(without)).toEqual([[3, 25]]);
        const longer = applyOps(shorter, trimOps(shorter, { fromSec: 0, toSec: 30 }));
        const again = clockAfterTrim(trimmed, shorter, longer);
        expect(kept(applyOps(longer, withoutClock([speed as Proposal], again, longer)))).toEqual([[0, 30]]);
    });

    test("a very short first part stays beside the next one when the start moves earlier", () => {
        const parts = [
            { fromUs: 10_000_000, toUs: 10_020_000, speed: 1 },
            { fromUs: 10_030_000, toUs: 20_000_000, speed: 2 },
        ];
        const edited = applyOps(whole(30), [{ op: "reset", clips: parts }]);
        const longer = applyOps(whole(30), [
            { op: "reset", clips: [{ fromUs: 5_000_000, toUs: 20_000_000, speed: 1 }] },
        ]);
        const [step] = clockAfterTrim([{ id: "a", ops: [], before: parts, after: parts }], edited, longer);
        expect(step.before.map(({ fromUs, toUs }) => [fromUs, toUs])).toEqual([
            [5_000_000, 10_020_000],
            [10_030_000, 20_000_000],
        ]);
    });

    test("a very short last part stays beside the one before it when the end moves later", () => {
        const parts = [
            { fromUs: 10_000_000, toUs: 19_970_000, speed: 2 },
            { fromUs: 19_980_000, toUs: 20_000_000, speed: 1 },
        ];
        const edited = applyOps(whole(30), [{ op: "reset", clips: parts }]);
        const longer = applyOps(whole(30), [
            { op: "reset", clips: [{ fromUs: 10_000_000, toUs: 25_000_000, speed: 1 }] },
        ]);
        const [step] = clockAfterTrim([{ id: "a", ops: [], before: parts, after: parts }], edited, longer);
        expect(step.before.map(({ fromUs, toUs }) => [fromUs, toUs])).toEqual([
            [10_000_000, 19_970_000],
            [19_980_000, 25_000_000],
        ]);
    });

    test("a hook that plays first is not taken for the start", () => {
        const hooked = applyOps(whole(30), [{ op: "speed", from: 17, to: 19, factor: 1, replayAt: 0 }]);
        const [op] = trimOps(hooked, { fromSec: 2, toSec: 30 });
        expect(op).toEqual({ op: "cut", from: 0, to: 2 });
    });
});

describe("the pieces of a clip", () => {
    const spans = (project: EditProject) => piecesOf(project).map(({ fromSec, toSec }) => [fromSec, toSec]);

    test("a split plays everything, a piece goes out and comes back, and the cut closes", () => {
        const two = applyOps(whole(30), splitOps(whole(30), 12));
        expect(spans(two)).toEqual([
            [0, 12],
            [12, 30],
        ]);
        expect(() => splitOps(two, 12.05)).toThrow("a cut at this second already");
        const three = applyOps(two, splitOps(two, 20));
        const out = applyOps(three, cutOps(12, 20));
        expect(spans(out)).toEqual([
            [0, 12],
            [20, 30],
        ]);
        const [first, last] = piecesOf(out);
        const moved = applyOps(out, edgeOps(out, { piece: first.id, toSec: 14 }));
        expect(spans(applyOps(moved, edgeOps(moved, { piece: last.id, fromSec: 3 })))).toEqual([
            [0, 14],
            [14, 30],
        ]);
        expect(spans(applyOps(out, edgeOps(out, { piece: last.id, fromSec: 22 })))).toEqual([
            [0, 12],
            [22, 30],
        ]);
        expect(kept(applyOps(out, joinOps(out, 12)))).toEqual([[0, 30]]);
        expect(() => joinOps(whole(30), 12)).toThrow("no cut at this second");
    });

    test("pieces in another order keep their seconds, and each one says its place", () => {
        const two = applyOps(whole(30), splitOps(whole(30), 12));
        expect(piecesOf(two).some((piece) => "plays" in piece)).toBe(false);
        const turned = { ...two, clips: two.clips.toReversed() };
        expect(piecesOf(turned).map(({ fromSec, plays }) => [fromSec, plays])).toEqual([
            [0, 2],
            [12, 1],
        ]);
    });

    test("an effect that plays slower or once more is no cut", () => {
        const slow = applyOps(whole(30), [{ op: "speed", from: 10, to: 12, factor: 0.5 }]);
        expect(spans(slow)).toEqual([[0, 30]]);
        expect(spans(applyOps(whole(30), [{ op: "speed", from: 17, to: 19, factor: 1, replayAt: 0 }]))).toEqual([
            [0, 30],
        ]);
        const cut = applyOps(slow, cutOps(11, 20));
        expect(spans(cut)).toEqual([
            [0, 11],
            [20, 30],
        ]);
        expect(spans(applyOps(cut, joinOps(cut, 15)))).toEqual([[0, 30]]);
    });
});

const later = (bySec: number) => ({ bySec, beforeSec: 30, afterSec: 30 + bySec });

describe("times that move with their moment", () => {
    test("every name of a time moves, and a length does not", () => {
        const moved = shiftTimes(
            {
                atSec: 1,
                durationSec: 30,
                values: { when: { fromSec: 2, toSec: 3 }, size: 1.4 },
                ops: [
                    { op: "text", from: 2, to: 3, text: "x", y: 0.4 },
                    { op: "layerAdd", source: "movie", startUs: 0, endUs: 5_000_000, x: 0.5 },
                    { op: "layerAdd", source: "movie", startUs: 5_000_000, endUs: 30_000_000, x: 0.5 },
                    { op: "layerAdd", kind: "image", startUs: 0, endUs: 2_000_000, x: 0.5 },
                    { op: "shape", from: 1, to: 2, at: { x: 0.1, y: 0.2 }, track: [{ at: 1.5, x: 0 }] },
                ],
                music: { startMs: 500, inWhole: { atUs: 7, lengthUs: 9 } },
            },
            later(10)
        );
        // The two scenes of the layout reach the new ends; a card at the start stays at its moment.
        expect(moved).toEqual({
            atSec: 11,
            durationSec: 30,
            values: { when: { fromSec: 12, toSec: 13 }, size: 1.4 },
            ops: [
                { op: "text", from: 12, to: 13, text: "x", y: 0.4 },
                { op: "layerAdd", source: "movie", startUs: 0, endUs: 15_000_000, x: 0.5 },
                { op: "layerAdd", source: "movie", startUs: 15_000_000, endUs: 40_000_000, x: 0.5 },
                { op: "layerAdd", kind: "image", startUs: 10_000_000, endUs: 12_000_000, x: 0.5 },
                { op: "shape", from: 11, to: 12, at: { x: 0.1, y: 0.2 }, track: [{ at: 11.5, x: 0 }] },
            ],
            music: { startMs: 500, inWhole: { atUs: 7, lengthUs: 9 } },
        });
    });

    test("an id follows its moment, and one that belongs to the whole clip stays", () => {
        const item = (parts: { id: string; effect: string; atSec: number; toSec?: number; momentSec?: number }) => ({
            size: "small" as const,
            reason: "r",
            score: 1,
            ops: [],
            state: "accepted" as const,
            toSec: parts.atSec + 1,
            ...parts,
        });
        const zoom = { id: "punch-in-174", effect: "punch-in", atSec: 17.4 };
        expect(shiftedId(item(zoom), later(10.03))).toBe("punch-in-274");
        expect(shiftedId(item({ ...zoom, atSec: 20, momentSec: 17.4 }), later(1))).toBe("punch-in-184");
        expect(shiftedId(item({ ...zoom, id: "mine" }), later(10))).toBe("mine");
        const captions = { id: "acting-captions-0", effect: "acting-captions", atSec: 0 };
        expect(shiftedId(item({ ...captions, toSec: 30 }), later(10))).toBe("acting-captions-0");
        expect(shiftedId(item({ ...captions, toSec: 2 }), later(10))).toBe("acting-captions-100");
    });
});

describe("more of the recording", () => {
    const home = process.env.GENESIS_TOOLS_HOME;
    let folder = "";

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), "clips-trim-"));
        process.env.GENESIS_TOOLS_HOME = folder;
    });

    afterEach(() => {
        process.env.GENESIS_TOOLS_HOME = home;
        rmSync(folder, { recursive: true, force: true });
    });

    function made(source: Partial<Clip["source"]> = {}): Clip {
        const movie = join(folder, "movie.mp4");
        writeFileSync(movie, "old");
        const clip = saveClip({
            version: 1,
            id: "a-clip",
            title: "A clip",
            streamer: "streamer-a",
            language: "cs",
            movie,
            durationSec: 30,
            source: {
                site: "twitch",
                url: "https://www.twitch.tv/videos/1000001",
                fromSec: 100,
                toSec: 130,
                chat: null,
                ...source,
            },
            candidateId: null,
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        const project = applyOps({ ...whole(30), source: { ...whole(30).source, video: movie } }, [
            { op: "text", from: 5, to: 7, text: "Look", x: 0.5, y: 0.3 },
            {
                op: "layerAdd",
                kind: "video",
                source: "movie",
                name: "Face",
                crop: { x: 0, y: 0, width: 0.3, height: 0.3 },
                x: 0.5,
                y: 0.2,
                width: 1,
                startUs: 0,
                endUs: 30_000_000,
            },
        ]);
        writeProject(editPathOf(movie), project);
        writeUndoJournal(editPathOf(movie), {
            steps: [{ before: whole(30), afterRevision: 1, ops: ["text"] }],
            redo: [],
        });
        saveFacts({
            version: 1,
            movie,
            durationSec: 30,
            sensors: [{ id: "head", version: 2 }],
            facts: [
                { kind: "webcam-box", fromSec: 0, toSec: 30, box: { x: 0, y: 0, width: 0.3, height: 0.3 }, score: 1 },
                { kind: "word", fromSec: 5, toSec: 5.4, text: "look", estimated: false },
            ],
        });
        saveProposals({
            version: 1,
            movie,
            proposals: [
                {
                    id: "face-over-game-0",
                    effect: "face-over-game",
                    atSec: 0,
                    toSec: 30,
                    size: "small",
                    reason: "r",
                    score: 1,
                    ops: [],
                    state: "accepted",
                },
                {
                    id: "hook-text-50",
                    effect: "hook-text",
                    atSec: 5,
                    toSec: 7,
                    size: "small",
                    reason: "r",
                    score: 1,
                    ops: [{ op: "text", from: 5, to: 7, text: "Look" }],
                    state: "accepted",
                },
            ],
        });
        writeFileSync(
            transcriptPathFor(movie),
            SafeJSON.stringify({ text: "look", segments: [{ text: "look", start: 5, end: 5.4 }], duration: 30 })
        );
        return clip;
    }

    function longer(clipStartsAtSec: number, durationSec: number) {
        const path = join(folder, "longer.mp4");
        writeFileSync(path, "new");
        return { path, durationSec, width: 852, height: 480, clipStartsAtSec };
    }

    test("everything keeps its moment, and the layout covers the new seconds", async () => {
        const clip = await moveInto(made(), longer(12, 42));
        expect(clip.durationSec).toBe(42);
        expect(clip.source).toMatchObject({ fromSec: 88, toSec: 130 });
        expect(readFileSync(clip.movie, "utf8")).toBe("new");
        const project = readProject(editPathOf(clip.movie));
        expect(project.source).toMatchObject({ durationUs: 42_000_000, width: 852, height: 480 });
        expect(kept(project)).toEqual([[12, 42]]);
        expect(project.layers?.media.map(({ startUs, endUs }) => [startUs, endUs])).toEqual([[0, 42_000_000]]);
        expect(SafeJSON.stringify(project.texts)).toContain('"startUs":17000000');
        expect(readUndoJournal(editPathOf(clip.movie)).steps[0].before.source.durationUs).toBe(42_000_000);
        const facts = readFacts(clip.movie);
        expect(facts?.facts.map((fact) => ("fromSec" in fact ? [fact.fromSec, fact.toSec] : null))).toEqual([
            [0, 42],
            [17, 17.4],
        ]);
        expect(facts?.sensors).toEqual([]);
        const [layout, hook] = readProposals(clip.movie)?.proposals ?? [];
        expect(layout).toMatchObject({ id: "face-over-game-0", atSec: 0, toSec: 42 });
        expect(hook).toMatchObject({
            id: "hook-text-170",
            atSec: 17,
            toSec: 19,
            ops: [{ from: 17, to: 19 }],
        });
        expect(readFileSync(transcriptPathFor(clip.movie), "utf8")).toContain('"start": 17');
        expect(readClip("a-clip").source.fromSec).toBe(88);
    });

    test("a write that fails puts the movie and every record back on the old clock", async () => {
        const clip = made();
        const files = [clip.movie, editPathOf(clip.movie), transcriptPathFor(clip.movie)];
        const before = files.map((path) => readFileSync(path, "utf8"));
        // A folder where the next transcript is written first, so that write fails after the edit was replaced.
        mkdirSync(`${transcriptPathFor(clip.movie)}.next`);

        await expect(moveInto(clip, longer(12, 42))).rejects.toThrow();
        expect(files.map((path) => readFileSync(path, "utf8"))).toEqual(before);
        expect(readClip(clip.id).source).toEqual(clip.source);
        expect(existsSync(`${clip.movie}.before`)).toBe(false);
    });

    test("the clip in another shape moves with it, and what somebody did there stays", async () => {
        const wide = formatNamed("16x9");
        const clip = made();
        const path = faceEditPath(clip.id, wide.id);
        await settleFace(clip, wide);
        await applyEdit(path, [{ op: "text", from: 8, to: 9, text: "Only here", x: 0.5, y: 0.3 }]);
        await settleFace(clip, wide);
        const next = await moveInto(clip, longer(12, 42));
        const { edit, derived } = await faceNow(next, wide);
        expect(kept(edit)).toEqual([[12, 42]]);
        expect(edit.texts?.find(({ text }) => text === "Only here")?.startUs).toBe(20_000_000);
        expect(derived?.byHand).toEqual(["what stands on the picture"]);
        expect(editMark(edit)).toBe(editMark(readProject(path)));
    });

    test("a drag to the left loads more once, and the next one finds its seconds there", async () => {
        let loads = 0;
        const load: LoadLonger = async (_clip, range, { dir }) => {
            loads++;
            const path = join(dir, "part.mp4");
            writeFileSync(path, "new");
            return {
                path,
                durationSec: 30 + (100 - range.fromSec),
                width: 852,
                height: 480,
                clipStartsAtSec: 100 - range.fromSec,
            };
        };
        const clip = made();
        const ahead = await loadAhead(clip, { load, height: 480 });
        expect(ahead).toMatchObject({ state: "ready", fromSec: 90, clipStartsAtSec: 10 });
        await loadAhead(clip, { load, height: 480 });
        expect(loads).toBe(1);
        expect(takeAhead(clip, { fromSec: 98, toSec: 130 }, 480)?.clipStartsAtSec).toBe(10);
        expect(takeAhead(clip, { fromSec: 98, toSec: 130 }, 1080)).toBeNull();
        expect(takeAhead(clip, { fromSec: 80, toSec: 130 }, 480)).toBeNull();
        const far = await longerPiece(clip, { fromSec: 80, toSec: 130 }, { load, height: 480 });
        expect(loads).toBe(2);
        expect(far.clipStartsAtSec).toBe(30);
        expect(existsSync(far.path)).toBe(true);
    });

    test("a recording that is gone stops the bracket at the edge and says why", async () => {
        const clip = made();
        const load: LoadLonger = async () => {
            throw new Error("VOD 1000001 was not found");
        };
        expect(await loadAhead(clip, { load, height: 480 })).toMatchObject({ state: "gone" });
        expect(await trimState(clip)).toMatchObject({
            beforeSec: 0,
            afterSec: 0,
            whyBefore: "The recording cannot be loaded any more, so the clip keeps its seconds.",
        });
        expect(trimClip("a-clip", { fromSec: -2, toSec: 30 })).rejects.toThrow("cannot be loaded any more");
    });

    test("a viewer's clip whose recording is gone gives the seconds that it has itself", async () => {
        const clip = made({ url: "https://kick.com/streamer-a/clips/clip_1", site: "kick" });
        const load: LoadLonger = async (_clip, _range, { dir }) => {
            const path = join(dir, "viewer.mp4");
            writeFileSync(path, "new");
            return { path, durationSec: 60, width: 852, height: 480, clipStartsAtSec: 6, isAll: true };
        };
        expect(await trimState(clip)).toMatchObject({
            beforeSec: 0,
            afterSec: 0,
            whyBefore: "This is a viewer's clip, and its place in the recording is not looked up yet.",
        });
        await loadAhead(clip, { load, height: 480 });
        expect(await trimState(clip)).toMatchObject({
            beforeSec: 6,
            afterSec: 24,
            whyBefore: "The viewer's clip starts here, and the recording is gone.",
        });
        expect(trimClip("a-clip", { fromSec: -9, toSec: 30 })).rejects.toThrow("the recording is gone");
    });

    test.skipIf(!Bun.which("ffmpeg"))("a cut of his while more of the clip is loaded stays", async () => {
        const clip = made();
        // The size of the new part is taken from the movie that is there.
        const picture = ["-f", "lavfi", "-i", "color=gray:s=64x36:r=10:d=1", "-c:v", "libx264", "-y", clip.movie];
        await runVideoCommand({ command: ["ffmpeg", "-v", "error", ...picture] });
        const size = statSync(clip.movie).size;
        const load: LoadLonger = async (_clip, _range, { dir }) => {
            const path = join(dir, "longer.mp4");
            writeFileSync(path, "longer");
            writeProject(editPathOf(clip.movie), {
                ...readProject(editPathOf(clip.movie)),
                clips: [{ ...whole(30).clips[0], fromUs: 0, toUs: 20_000_000 }],
            });
            return { path, durationSec: 40, width: 852, height: 480, clipStartsAtSec: 10 };
        };

        await expect(trimClip(clip.id, { fromSec: -2, toSec: 30 }, { load })).rejects.toThrow("your cut stays");
        expect(statSync(clip.movie).size).toBe(size);
        expect(readClip(clip.id).durationSec).toBe(30);
    });

    test("a transcript that was written from the movie as it was moves along when the clip got longer", async () => {
        const was = made();
        changeClip(was.id, () => ({ durationSec: 40, source: { ...was.source, fromSec: 90 } }));
        const path = transcriptPathFor(was.movie);
        writeFileSync(path, SafeJSON.stringify({ duration: 30, segments: [{ start: 1, end: 4, text: "Close." }] }));

        await followMove(was, [path]);

        expect(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true })).toEqual({
            duration: 40,
            segments: [{ start: 11, end: 14, text: "Close." }],
        });
    });

    test("the network being away is no reason to give a recording up", async () => {
        const clip = made();
        const load: LoadLonger = async () => {
            throw new Error("Unable to connect");
        };
        expect(loadAhead(clip, { load, height: 480 })).rejects.toThrow("Unable to connect");
        expect(readAhead(clip)).toBeNull();
    });

    test("a clip that came as a file says why there is no more", async () => {
        made({ site: "file", url: null });
        expect(trimClip("a-clip", { fromSec: -2, toSec: 30 })).rejects.toThrow("This clip came as a file");
        expect(existsSync(join(folder, "longer.mp4"))).toBe(false);
    });
});
