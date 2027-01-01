import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { projectPathFor, readProject, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { addClip } from "./add";
import { clipsOfRun } from "./agent/prepare-many";
import { clipRows } from "./agent/start";
import { saveCandidates } from "./candidates";
import { listClips, readClip, saveClip } from "./clip";
import { decideClip, decisionOf, PERSON } from "./clip-decision";
import { clipIdFrom, cutCandidate, locateCandidate } from "./cut";
import type { Levels } from "./cut-edges";
import type { Actor } from "./decision";
import { heardLines } from "./heard-words";
import { clipDir, transcriptPathFor } from "./paths";
import { plainError } from "./plain-error";
import { prepareClips, prepareWords } from "./prepare";
import { chooseMoments, type RatedMoment } from "./prepare/choose";
import type { Gate } from "./prepare/follow";
import type { PrepareDeps } from "./prepare/live";
import { chooseSeen, darkShare, seenMoment } from "./prepare/look";
import { clippedRange, loudestNear, momentRange } from "./prepare/range";
import { draftRows, setDraftState } from "./prepare/rows";
import { noRecording } from "./prepare/source";
import { changeDraft, type PrepareRun, readDraft, readPrepareFile } from "./prepare/state";
import { worthTaking } from "./prepare/taste";
import type { Proposal } from "./proposals";
import { whyFromWords } from "./reasons";
import { SIZE } from "./scenes/pictures";
import { changeStreamerMemory } from "./streamer-memory";
import { factsWith, WEBCAM } from "./test-facts";
import { groupViewerClips, joinMoments, viewerReasons, viewerScore, viewerWhy } from "./viewer-moments";
import { windowsOf } from "./webcam-window";

describe("a name that gives no recording", () => {
    const say = (tries: Array<[string, string | null]>) =>
        plainError(
            noRecording(
                "alice_b",
                tries.map(([site, why]) => ({ site, error: why === null ? null : new Error(why) }))
            )
        ).say;
    const nobody = "Kick has no such channel or clip (https://kick.com/api/v2/channels/alice_b)";

    test("is a wrong name, a channel without streams, or a site that did not answer", () => {
        expect(
            say([
                ["kick", nobody],
                ["twitch", 'Twitch has no channel "alice_b"'],
            ])
        ).toBe(
            'Nobody with the name "alice_b" is on Kick or Twitch. Look at the spelling, or paste the link of a stream.'
        );
        expect(
            say([
                ["kick", nobody],
                ["twitch", null],
            ])
        ).toBe('"alice_b" has no finished stream that everybody may see. Paste the link of one.');
        expect(
            say([
                ["kick", nobody],
                ["twitch", "fetch failed"],
            ])
        ).toBe("The site did not answer. Look at your network and try again.");
    });
});

const moment = (id: string, peakSec: number, score: number, kind = "laugh"): RatedMoment => ({
    momentId: `v-${id}`,
    stream: "v",
    peakSec,
    clipped: null,
    title: null,
    score,
    kind,
    reasons: ["loud"],
    why: [],
    file: null,
});

describe("choosing the moments", () => {
    test("weak ones and near ones are left out, and fewer is said", () => {
        const choice = chooseMoments(
            [moment("a", 100, 20), moment("b", 200, 19), moment("c", 900, 12), moment("d", 2000, 3)],
            { count: 5 }
        );
        expect(choice.picks.map((pick) => pick.momentId)).toEqual(["v-a", "v-c"]);
        expect(choice.note).toContain("2 of 5");
    });

    test("the sentence counts the clips that are there, not only the ones that this run adds", () => {
        const weak = [moment("a", 100, 20), moment("d", 2000, 3)];
        const taken = [{ stream: "v", peakSec: 100 }];
        expect(chooseMoments(weak, { count: 4, taken, have: 1 }).note).toContain("1 of 5");
    });

    test("another kind of moment wins over one more of the same", () => {
        const moments = [moment("a", 0, 20), moment("b", 1000, 15), moment("c", 2000, 14, "shock")];
        expect(chooseMoments(moments, { count: 2 }).picks.map((pick) => pick.momentId)).toEqual(["v-a", "v-c"]);
    });

    test("a moment beside a clip that exists is not chosen again", () => {
        const taken = [{ stream: "v", peakSec: 100 }];
        expect(chooseMoments([moment("a", 150, 20)], { count: 1, taken }).picks).toEqual([]);
        expect(chooseMoments([{ ...moment("a", 150, 20), stream: "w" }], { count: 1, taken }).picks).toHaveLength(1);
    });
});

describe("a moment that nobody can see", () => {
    const grey = (value: (x: number) => number) =>
        Uint8Array.from({ length: SIZE.width * SIZE.height }, (_, index) => value(index % SIZE.width));

    test("the share of the picture without light, over all seconds", () => {
        const night = grey((x) => (x < 0.75 * SIZE.width ? 12 : 90));
        expect(darkShare([night, night, grey(() => 200)])).toBeCloseTo(0.5, 2);
        expect(darkShare([])).toBeNull();
    });

    test("it counts less and says why; a night scene with lamps and an unknown picture keep their score", () => {
        // Shares of real clips: a car in the dark 0.51, a bicycle at night beside a lit shop 0.37, a day 0.03.
        const black = seenMoment(moment("a", 0, 20), 0.51);
        expect(black.score).toBeCloseTo(13.6, 1);
        expect(black.reasons.at(-1)).toContain("51% of it is almost black");
        expect(seenMoment(moment("a", 0, 20), 0.37)).toEqual({ ...moment("a", 0, 20), score: 19.2 });
        expect(seenMoment(moment("a", 0, 20), 0.03)).toEqual(moment("a", 0, 20));
        expect(seenMoment(moment("a", 0, 20), null)).toEqual(moment("a", 0, 20));
    });

    test("only what can win is looked at, and the next best takes the place of a black one", async () => {
        const looked: string[] = [];
        const all = [moment("a", 0, 20), moment("b", 1000, 15, "shock"), moment("c", 2000, 9, "loud")];
        const choice = await chooseSeen(all, { count: 1 }, async ({ momentId }) => {
            looked.push(momentId);
            return momentId === "v-a" ? 0.8 : 0.1;
        });
        expect(choice.picks.map((pick) => pick.momentId)).toEqual(["v-b"]);
        expect(looked).toEqual(["v-a", "v-b"]);
    });
});

describe("the range of a moment", () => {
    /** Talk at -20 dB from 100 s, silent at the given seconds, and a shout at the peak. */
    const levels = (silent: number[], loud: [number, number]): Levels => ({
        fromSec: 100,
        stepSec: 0.1,
        db: Array.from({ length: 1000 }, (_, i) => {
            const atSec = 100 + i / 10;

            if (silent.some((sec) => atSec >= sec && atSec < sec + 0.8)) {
                return -50;
            }

            return atSec >= loud[0] && atSec < loud[1] ? -8 : -20;
        }),
    });

    test("it starts after a pause, keeps the reaction and ends in a pause", () => {
        const range = momentRange({
            peakSec: 150,
            levels: levels([131, 145, 152.5, 159], [150, 156]),
            words: null,
            within: { fromSec: 100, toSec: 200 },
        });
        expect(range).toMatchObject({ start: "pause", end: "pause" });
        expect(range.fromSec).toBeCloseTo(131.6, 0);
        expect(range.toSec).toBeCloseTo(159.4, 0);
    });

    test("whole sentences win when there are words", () => {
        const say = (fromSec: number, text: string) => ({ fromSec, toSec: fromSec + 0.4, text });
        const words = [
            say(120, "a"),
            say(120.5, "konec."),
            say(130, "Tak"),
            say(130.5, "poslouchej"),
            say(149, "bum!"),
            say(149.5, "a"),
            say(150, "dost."),
            say(156, "Dal"),
        ];
        const range = momentRange({ peakSec: 149, levels: null, words, within: { fromSec: 0, toSec: 1000 } });
        expect(range).toMatchObject({ start: "sentence", end: "sentence" });
        expect(range.fromSec).toBeCloseTo(129.8, 1);
        expect(range.toSec - 149).toBeGreaterThanOrEqual(4);
    });

    test("a short file is used whole", () => {
        const range = momentRange({
            peakSec: 110,
            levels: levels([], [110, 111]),
            words: null,
            within: { fromSec: 100, toSec: 116 },
        });
        expect(range.toSec - range.fromSec).toBeGreaterThanOrEqual(13);
        expect(range.toSec).toBeLessThanOrEqual(116);
    });

    test("the shout near a roughly placed moment is its peak", () => {
        expect(loudestNear(155, levels([], [148, 149]))).toBeCloseTo(148.3, 0);
        expect(loudestNear(155, levels([], [190, 191]))).toBe(155);
    });
});

describe("clips of viewers", () => {
    const clip = (atSec: number, views: number, maker: string | number | null) => ({
        atSec,
        durationSec: 30,
        title: "ta chvile",
        views,
        maker,
    });

    test("overlapping clips are one moment, and people count more than one person's many clips", () => {
        const groups = groupViewerClips([clip(100, 10, "alice"), clip(110, 5, "bob"), clip(500, 90, "alice")]);
        expect(groups.map((group) => group.clips.length)).toEqual([2, 1]);
        // The number on a card of a clip from a folder: there is no signals.json to read it from.
        expect(viewerWhy(groups[0])).toMatchObject({
            reason: "viewers",
            count: 2,
            say: viewerReasons(groups[0].clips)[0],
        });
        expect(whyFromWords(viewerReasons(groups[0].clips), groups[0])).toMatchObject([
            { reason: "viewers", count: 2 },
        ]);
        // Three clips of one fan are one viewer, and three of nobody known are three clips and no viewers.
        expect(viewerWhy({ ...groups[0], clips: [clip(1, 5, 1), clip(2, 5, 1), clip(3, 5, 1)] })).toMatchObject({
            ...{ count: 1, counts: "viewers", say: "1 viewer made a clip of it, seen 15 times" },
        });
        expect(viewerWhy({ ...groups[0], clips: [clip(1, 5, null), clip(2, 5, 1), clip(3, 5, null)] })).toMatchObject({
            ...{ count: 3, counts: "clips", say: "viewers made 3 clips of it, seen 15 times" },
        });
        expect(groups[0].peakSec).toBeGreaterThan(110);
        expect(groups[0].peakSec).toBeLessThan(130);
        expect(viewerScore([clip(1, 5, "alice"), clip(2, 5, "bob")])).toBeGreaterThan(
            viewerScore([clip(1, 5, "alice"), clip(2, 5, "alice")])
        );
    });

    test("every clip stands in exactly one moment, also in a long chain of them", () => {
        const many = Array.from({ length: 200 }, (_, at) => clip((at * 7) % 900, 1 + (at % 5), at));
        const groups = groupViewerClips(many);
        const placed = groups.flatMap((group) => group.clips);

        expect(placed).toHaveLength(many.length);
        expect(new Set(placed)).toEqual(new Set(many));

        for (const { clips, peakSec } of groups) {
            expect(clips.every((item) => item.atSec <= peakSec && item.atSec + item.durationSec >= peakSec)).toBe(true);
        }
    });

    test("what most viewers cut out says where the moment starts and ends", () => {
        const cut = (atSec: number, toSec: number, views = 1) => ({
            ...clip(atSec, views, "x"),
            durationSec: toSec - atSec,
        });
        const [group, ...others] = groupViewerClips([
            cut(100, 190),
            cut(114, 141, 12),
            cut(116, 141, 20),
            cut(116, 142),
            cut(118, 141),
            cut(150, 180),
        ]);
        expect([group.fromSec, group.toSec]).toEqual([116, 141]);
        expect(others.map((other) => other.clips.length)).toEqual([1]);
        const within = { fromSec: 90, toSec: 200 };
        const range = clippedRange({ clipped: group, peakSec: 119, levels: null, words: null, within });
        expect(range).toMatchObject({ fromSec: 114, toSec: 141 });
    });

    test("chat and clips of one moment add up", () => {
        const heard = { fromSec: 100, toSec: 160, peakSec: 130, kind: "laugh", score: 8, reasons: ["chat"], why: [] };
        const clipped = {
            fromSec: 110,
            toSec: 140,
            peakSec: 125,
            kind: "clipped",
            score: 5,
            reasons: ["clip"],
            why: [],
        };
        const [one, two] = joinMoments([heard], [clipped, { ...clipped, peakSec: 900 }]);
        expect(one).toMatchObject({ score: 13, peakSec: 125, kind: "laugh", reasons: ["clip", "chat"] });
        expect(two.peakSec).toBe(900);
    });

    test("stretches that overlap are one moment, also when the viewers' peak lies behind it", () => {
        const heard = { fromSec: 100, toSec: 110, peakSec: 105, kind: "laugh", score: 8, reasons: ["chat"], why: [] };
        const late = { ...heard, fromSec: 105, toSec: 135, peakSec: 124, kind: "clipped", reasons: ["clip"] };
        expect(joinMoments([heard], [late])).toMatchObject([{ fromSec: 100, toSec: 124, peakSec: 124 }]);
    });

    test("a clip that names nobody is a person of its own, whatever a maker is called", () => {
        const named = clip(1, 5, "clip 1");
        const nameless = { ...clip(2, 5, "x"), maker: null };
        expect(viewerScore([named, nameless])).toBeGreaterThan(viewerScore([named, { ...nameless, maker: "clip 1" }]));
    });
});

describe("what a draft takes", () => {
    const item = (id: string, change: Partial<Proposal>): Proposal => ({
        id,
        effect: id,
        atSec: 1,
        toSec: 2,
        size: "small",
        reason: "",
        score: 0.6,
        ops: [{ op: "zoom", from: 1, to: 2, scale: 1.3 }],
        state: "proposed",
        ...change,
    });

    test("words and guards always, then few good effects with room between them", () => {
        const taken = worthTaking([
            item("captions", { effect: "acting-captions", score: 0.3 }),
            item("blur", { effect: "private-blur", score: 0.3 }),
            item("weak", { size: "large", score: 0.35, atSec: 25 }),
            item("first", { size: "large", score: 0.7, atSec: 5 }),
            item("near", { size: "large", score: 0.6, atSec: 11 }),
            item("later", { size: "large", score: 0.5, atSec: 15 }),
            item("small-1", {}),
            item("small-2", {}),
            item("small-3", {}),
            item("note", { ops: [] }),
            item("number", { effect: "score-change", score: 0.9 }),
            item("replay", { size: "star", score: 0.5 }),
        ]);
        expect(taken.map((entry) => entry.id)).toEqual(["captions", "blur", "first", "small-1", "small-2", "later"]);
    });

    test("one zoom on the face, the strongest; the others wait in the list", () => {
        const zoom = (id: string, atSec: number, score: number) =>
            item(id, { effect: "punch-in", size: "large", atSec, score });
        const zooms = [zoom("early", 3, 0.6), zoom("strongest", 15, 0.8), zoom("late", 27, 0.7)];
        expect(worthTaking(zooms).map((entry) => entry.id)).toEqual(["strongest"]);
    });
});

describe("words that a model heard", () => {
    const line = (text: string, start: number | null, end: number | null) => ({ text, start, end });

    test("a loop, a noise and a line without a start were never said", () => {
        const loop = ["Konec.", "Koneco.", "Koneca.", "Konece."].map((text, i) => line(text, 20 + i, 21 + i));
        const lines = [
            line("Hej, kdo mi to naboural?", 9, 11),
            line("Khh...", 12, 13),
            line("jo jo jo jo ne ne jo jo", 14, 16),
            line("Ztracená věta", null, null),
            ...loop,
        ];
        expect(heardLines(lines, 30)).toEqual([{ text: "Hej, kdo mi to naboural?", start: 9, end: 11 }]);
    });

    test("a line in another script is speech, not a noise", () => {
        const lines = [line("Привет всем", 1, 2), line("こんにちは", 3, 4), line("Khh...", 5, 6)];
        expect(heardLines(lines, 30).map(({ text }) => text)).toEqual(["Привет всем", "こんにちは"]);
    });

    test("a line without an end stops at the next one or at the end of the clip", () => {
        const lines = [line("Co děláš ty magore?", 8, null), line("Nic.", 9, 8), line("Tak ahoj všem", 29, 90)];
        expect(heardLines(lines, 30).map(({ start, end }) => [start, end])).toEqual([
            [8, 9],
            [9, 10],
            [29, 30],
        ]);
    });

    test("they stay a proposal in a draft", () => {
        const open = { atSec: 0, toSec: 2, size: "small" as const, reason: "", score: 0.9, state: "proposed" as const };
        const captions = {
            ...open,
            id: "c",
            effect: "acting-captions",
            ops: [{ op: "text", text: "a", from: 0, to: 1 }],
        };
        const file = [captions] as Proposal[];
        expect(worthTaking(file)).toHaveLength(1);
        expect(worthTaking(file, { heard: true })).toEqual([]);
    });
});

describe("the webcam window of a recording", () => {
    const found = (fromSec: number, toSec: number, score = 1) => ({
        kind: "webcam-box" as const,
        fromSec,
        toSec,
        box: WEBCAM,
        score,
    });

    test("every place in which the clips show it counts, the longest first, and an unsure one does not", () => {
        const below = { ...WEBCAM, y: 0.686 };
        const clips = [
            factsWith([found(0, 10, 0.8), { ...found(10, 30), box: below }]),
            factsWith([{ ...found(0, 9), box: { ...WEBCAM, x: WEBCAM.x + 0.004 } }, found(12, 20, 0.5)]),
            factsWith([{ ...found(0, 30, 0.5), box: { ...WEBCAM, x: 0 } }]),
        ];
        expect(windowsOf(clips)).toEqual([{ ...WEBCAM, x: WEBCAM.x + 0.004 }, below]);
    });
});

describe("the whole chain", () => {
    const root = mkdtempSync(join(tmpdir(), "clips-prepare-"));
    let calls: string[] = [];
    let run = 0;
    /** Per movie: what the director would propose, and what the edit took. */
    let boards = new Map<string, Proposal[]>();

    beforeEach(() => {
        run += 1;
        env.testing.set("GENESIS_TOOLS_HOME", join(root, `home-${run}`));
        calls = [];
        boards = new Map();
    });
    afterAll(() => {
        env.testing.unset("GENESIS_TOOLS_HOME");
        rmSync(root, { recursive: true, force: true });
    });

    const source = {
        kind: "recording" as const,
        id: "kick-1",
        from: "https://kick.com/streamer-a/videos/1",
        title: "A long night",
        streamer: "streamer-a",
        site: "kick" as const,
    };
    const proposal = (id: string, effect: string, ops: Proposal["ops"]): Proposal => ({
        id,
        effect,
        atSec: 1,
        toSec: 2,
        size: "small",
        reason: `${effect} here`,
        score: 0.5,
        ops,
        state: "proposed",
    });

    function chain(change: Partial<PrepareDeps> = {}): PrepareDeps {
        return {
            requireApp: () => {},
            resolve: async () => source,
            chat: async () => {
                calls.push("chat");
            },
            curves: async () => {
                calls.push("curves");
            },
            moments: async () => {
                calls.push("moments");
                return [moment("1", 1000, 20), moment("2", 5000, 15, "shock"), moment("3", 9000, 12)];
            },
            look: async () => 0,
            cut: async (picked) => {
                calls.push(`cut ${picked.momentId}`);
                const id = clipIdFrom(picked.momentId);
                const movie = join(clipDir(id), "movie.mp4");
                const clip = {
                    version: 1 as const,
                    id,
                    title: "A long night",
                    streamer: "streamer-a",
                    language: "cs",
                    movie,
                    durationSec: 30,
                    source: { site: "kick" as const, url: source.from, fromSec: 980, toSec: 1010, chat: null },
                    candidateId: picked.momentId,
                    createdAt: "2026-01-01T00:00:00.000Z",
                };
                const saved = saveClip(clip);
                writeFileSync(movie, "movie");
                boards.set(movie, [
                    proposal("layout", "head-center", [{ op: "frame", aspect: "9:16", fit: "cover", padding: 0 }]),
                    proposal("punch", "punch-in", [{ op: "zoom", from: 1, to: 2, scale: 1.3 }]),
                    proposal("warning", "cut-warning", []),
                ]);
                return { clip: saved, quality: "low", notes: [] };
            },
            scan: async (movie) => {
                calls.push(`scan ${movie.split("/").at(-2)}`);
            },
            propose: async (movie) => ({ version: 1, movie, proposals: boards.get(movie) ?? [] }),
            guard: async (movie) => ({ version: 1, movie, proposals: boards.get(movie) ?? [] }),
            accept: async (movie, ids) => {
                calls.push(`accept ${ids.join("+")}`);
                const path = projectPathFor(movie);
                const size = { durationUs: 30_000_000, width: 852, height: 480 };
                const edit = existsSync(path) ? readProject(path) : wholeProject({ video: movie, ...size });
                writeProject(path, {
                    ...edit,
                    markers: [...(edit.markers ?? []), { atUs: ids.length, label: ids[0], id: `m${ids[0]}` }],
                });
                const next = (boards.get(movie) ?? []).map((item) =>
                    ids.includes(item.id) ? { ...item, state: "accepted" as const } : item
                );
                boards.set(movie, next);
                const file = { version: 1 as const, movie, proposals: next };
                return { file, changed: [], unchanged: [], learned: false, warnings: [] };
            },
            hide: async () => {},
            titles: async (clip) => {
                calls.push(`titles ${clip.id}`);
                boards.set(clip.movie, [
                    ...(boards.get(clip.movie) ?? []),
                    proposal("hook", "hook-text", [{ op: "text", text: "Ty jo", from: 0, to: 2 }]),
                ]);
                return {} as Awaited<ReturnType<PrepareDeps["titles"]>>;
            },
            preview: async (clip) => {
                calls.push(`preview ${clip.id}`);
                return { movie: clip.movie, poster: null };
            },
            cutout: async (movie) => {
                calls.push(`head ${movie.split("/").at(-2)}`);
                return {
                    ...{
                        version: 1,
                        of: "",
                        verdict: "show",
                        reasons: [],
                        png: null,
                        atSec: 1,
                        head: null,
                        quality: 0.5,
                    },
                    madeAt: "2026-01-01T00:00:00.000Z",
                } as const;
            },
            transcribe: async (clip) => {
                calls.push(`transcribe ${clip.id}`);
                const segments = [{ start: 0, end: 2, text: "Ty jo." }];
                writeFileSync(transcriptPathFor(clip.movie), SafeJSON.stringify({ segments }));
            },
            ...change,
        };
    }

    const at =
        (signal: AbortSignal): Gate =>
        (_what, work) =>
            work({ signal, progress: () => {} });
    const options = (deps: PrepareDeps, abort = new AbortController(), onRun?: (run: PrepareRun) => void) => ({
        deps,
        gate: at(abort.signal),
        signal: abort.signal,
        onRun,
    });
    const editOf = (clipId: string) => readProject(projectPathFor(join(clipDir(clipId), "movie.mp4")));

    test("a file that was written again after its import is not taken for the old movie", async () => {
        const input = join(mkdtempSync(join(tmpdir(), "clips-reimport-")), "raw.mp4");
        writeFileSync(input, "first");
        const id = `raw-${createHash("sha1").update(`${input}:5`).digest("hex").slice(0, 6)}`;
        const movie = join(clipDir(id), "movie.mp4");
        mkdirSync(clipDir(id), { recursive: true });
        writeFileSync(movie, "first");
        saveClip({
            ...{ version: 1, id, title: "raw", streamer: null, language: null, movie, durationSec: 5 },
            source: { site: "file", url: null, fromSec: 0, toSec: 5, chat: null },
            ...{ candidateId: null, createdAt: "2026-01-01T00:00:00.000Z" },
        });
        expect((await addClip({ input, transcribe: false })).clip.id).toBe(id);
        // Another export over the same path, with the same number of bytes. It is no movie, so only the old answer passes.
        writeFileSync(input, "other");
        await expect(addClip({ input, transcribe: false })).rejects.toThrow();
    });

    test("drafts come out ready, the layout first, warnings as notes, and the words are one question", async () => {
        const seen: string[] = [];
        const done = await prepareClips(
            { source: "streamer-a", count: 2 },
            options(chain(), undefined, (row) => seen.push(`${row.step}:${row.clip ?? ""}`))
        );
        expect(done).toMatchObject({ state: "finished", clips: 2, ready: 2, failed: 0 });
        expect(done.words).toMatchObject({ clips: 2, soundSec: 60 });
        // An agent gets the clips of this run, not whatever else came in while it ran.
        const other = { ...clipRows()[0], id: "of-another-run" };
        expect(clipsOfRun(done, [...clipRows(), other]).map(({ id }) => id)).not.toContain("of-another-run");
        expect(clipsOfRun(done, clipRows())).toHaveLength(2);
        expect(done.words?.command).toContain("--words kick-1 --transcribe");
        expect(calls.filter((call) => call.startsWith("accept"))).toEqual([
            "accept layout",
            "accept punch",
            "accept layout",
            "accept punch",
        ]);
        expect(seen).toContain("scan:2");
        // Every clip is looked at before the first one is laid out.
        expect(calls.indexOf("scan v-2")).toBeLessThan(calls.indexOf("accept layout"));
        expect(draftRows()).toMatchObject([
            { clipId: "v-1", rank: 1, state: "draft", ready: true, touched: false, notes: ["cut-warning here"] },
            { clipId: "v-2", rank: 2, state: "draft", ready: true, touched: false },
        ]);
    });

    test("a second run repeats nothing, and a larger number only adds", async () => {
        await prepareClips({ source: "streamer-a", count: 1 }, options(chain()));
        calls = [];
        await prepareClips({ source: "streamer-a", count: 1 }, options(chain()));
        expect(calls).toEqual([]);
        await prepareClips({ source: "streamer-a", count: 2 }, options(chain()));
        expect(calls.filter((call) => call.startsWith("cut"))).toEqual(["cut v-2"]);
    });

    test("a run of the night loads the chat first, also when that fails, and one for the moments makes no clip", async () => {
        const night = { source: "streamer-a", count: 0, waitsForChat: true };
        await expect(prepareClips(night, options(chain()))).resolves.toMatchObject({ clips: 0, message: null });
        expect(calls).toEqual(["chat", "moments", "curves"]);
        expect(readPrepareFile("kick-1")).toMatchObject({ asked: { count: 0 }, clips: [] });
        calls = [];
        const noChat = chain({ chat: () => Promise.reject(new Error("the site is away")) });
        expect((await prepareClips({ ...night, count: 1 }, options(noChat))).ready).toBe(1);
    });

    test("a clip that fails does not stop the others, and the next run tries it again", async () => {
        const broken = chain({
            scan: async (movie) => {
                if (movie.includes("v-1")) {
                    throw new Error("no picture");
                }
            },
        });
        const first = await prepareClips({ source: "streamer-a", count: 2 }, options(broken));
        expect(first).toMatchObject({ state: "finished", ready: 1, failed: 1, message: "no picture" });
        calls = [];
        const second = await prepareClips({ source: "streamer-a", count: 2 }, options(chain()));
        expect(second).toMatchObject({ ready: 2, failed: 0 });
        expect(calls.filter((call) => /^(cut|scan)/.test(call))).toEqual(["scan v-1"]);
    });

    test("a stopped run goes on where it was", async () => {
        const abort = new AbortController();
        const stopping = chain({
            preview: async () => {
                abort.abort();
                abort.signal.throwIfAborted();
                return { movie: "", poster: null };
            },
        });
        await expect(prepareClips({ source: "streamer-a", count: 1 }, options(stopping, abort))).rejects.toThrow();
        expect(readPrepareFile("kick-1")?.clips[0].steps.preview.state).toBe("waiting");
        calls = [];
        const done = await prepareClips({ source: "streamer-a", count: 1 }, options(chain()));
        expect(calls).toEqual(["preview v-1", "head v-1"]);
        expect(done.ready).toBe(1);
    });

    test("what a person changed is never overwritten, and the other clips get their words", async () => {
        await prepareClips({ source: "streamer-a", count: 2 }, options(chain()));
        const path = projectPathFor(join(clipDir("v-1"), "movie.mp4"));
        writeProject(path, { ...editOf("v-1"), markers: [] });
        expect(draftRows().map((row) => row.touched)).toEqual([true, false]);
        const mine = editOf("v-1");
        calls = [];
        const done = await prepareWords("kick-1", options(chain()));
        expect(editOf("v-1")).toEqual(mine);
        expect(calls.filter((call) => call.startsWith("transcribe"))).toEqual(["transcribe v-1", "transcribe v-2"]);
        expect(calls).toContain("accept hook");
        expect(calls.filter((call) => call === "accept hook")).toHaveLength(1);
        expect(done.words).toBeNull();
        expect(readDraft("v-2")?.left).not.toBeNull();
    });

    test("sound that cannot be transcribed is a failure with its reason, and the drafts stay ready", async () => {
        await prepareClips({ source: "streamer-a", count: 1 }, options(chain()));
        const rows: PrepareRun[] = [];
        const deaf = chain({
            transcribe: async () => {
                throw new Error("no speech model");
            },
        });
        const run = prepareWords(
            "kick-1",
            options(deaf, undefined, (row) => rows.push(row))
        );
        await expect(run).rejects.toThrow("no speech model");
        expect(rows.at(-1)).toMatchObject({ state: "failed", message: "no speech model", ready: 1 });
        expect(draftRows()[0].ready).toBe(true);
    });

    test("a finished movie alone keeps nothing: only a person does", async () => {
        await prepareClips({ source: "streamer-a", count: 1 }, options(chain()));
        const exports = join(clipDir("v-1"), "exports");
        mkdirSync(exports, { recursive: true });
        writeFileSync(join(exports, "v-1.mp4"), "movie");
        expect(draftRows()).toMatchObject([{ clipId: "v-1", state: "draft" }]);
        expect(setDraftState("v-1", "picked").state).toBe("exported");
    });

    test("the app keeps nothing by itself: a cut of a person is kept, and one of a run waits for a word", async () => {
        const id = "twitch-1000001-1000";
        const url = "https://www.twitch.tv/videos/1000001";
        saveCandidates({
            version: 1,
            vod: {
                id: "twitch-1000001",
                url,
                site: "twitch",
                title: "",
                streamer: null,
                durationSec: 9000,
                chat: null,
            },
            foundAt: "2026-01-01T00:00:00.000Z",
            candidates: [{ id, vodUrl: url, fromSec: 1000, toSec: 1030, score: 9, reasons: [], state: "new" }],
        });
        const movie = join(clipDir(id), "movie.mp4");
        saveClip({
            version: 1,
            id,
            title: "",
            streamer: null,
            language: null,
            movie,
            durationSec: 30,
            source: { site: "twitch", url, fromSec: 1000, toSec: 1030, chat: null },
            candidateId: id,
            createdAt: "2026-01-01T00:00:00.000Z",
            origin: { kind: "moment", momentId: id },
        });
        writeFileSync(movie, "movie");
        const cutBy = (by: Actor) => cutCandidate({ id, transcribe: false, interactive: false, by });

        expect((await cutBy({ kind: "app", name: "prepare", session: null })).clip.decision).toBeNull();
        expect(locateCandidate(id).candidate.state).toBe("new");
        const { clip } = await cutBy({ kind: "agent", name: "claude", session: "s-1" });
        expect(clip.decision).toMatchObject({ is: "kept", by: { kind: "agent", name: "claude" } });
        expect(locateCandidate(id).candidate.state).toBe("kept");
    });

    test("what a person said in an older version still counts, and a clip that is made again keeps it", async () => {
        await prepareClips({ source: "streamer-a", count: 2 }, options(chain()));
        // The fake cut writes clips as an older version did: no origin and no decision.
        expect(listClips().map(decisionOf)).toEqual([null, null]);
        changeDraft("v-1", () => ({ state: "dropped" }));
        expect(decisionOf(readClip("v-1"))?.is).toBe("dropped");
        decideClip("v-1", "kept", PERSON);
        expect(readDraft("v-1")?.state).toBe("picked");
        const { decision: _decision, origin: _origin, ...again } = readClip("v-1");
        expect(saveClip({ ...again, title: "Made again" }).decision?.is).toBe("kept");
        decideClip("v-1", null, PERSON);
        expect(decisionOf(readClip("v-1"))).toBeNull();
    });

    test("the head for the card comes after every clip is ready, and a clip is whole without it", async () => {
        const noHead = async () => {
            calls.push("head");
            throw new Error("the app is too old");
        };
        const done = await prepareClips({ source: "streamer-a", count: 2 }, options(chain({ cutout: noHead })));
        expect(calls.lastIndexOf("preview v-2")).toBeLessThan(calls.indexOf("head"));
        expect(done).toMatchObject({ state: "finished", ready: 2, failed: 0, message: null });
        expect(draftRows().every((row) => row.ready)).toBe(true);
        // The next run tries it again, and one that a person does not want is not made.
        calls = [];
        await prepareClips({ source: "streamer-a", count: 2 }, options(chain()));
        expect(calls).toEqual(["head v-1", "head v-2"]);
        changeStreamerMemory("streamer-a", () => ({ cutout: "never" }));
        calls = [];
        await prepareClips({ source: "streamer-a", count: 3 }, options(chain()));
        expect(calls.filter((call) => call.startsWith("head"))).toEqual([]);
        expect(readPrepareFile("kick-1")?.clips[2].steps.cutout.state).toBe("skipped");
    });

    test("a dropped clip is left alone and is no part of the question", async () => {
        await prepareClips({ source: "streamer-a", count: 2 }, options(chain()));
        expect(setDraftState("v-1", "dropped").state).toBe("dropped");
        calls = [];
        await prepareWords("kick-1", options(chain()));
        expect(calls.filter((call) => call.includes("v-1"))).toEqual([]);
    });

    test("a title that fails leaves the clip ready", async () => {
        await prepareClips({ source: "streamer-a", count: 1 }, options(chain()));
        const full = chain({
            titles: async () => {
                throw new Error("the account is full");
            },
        });
        const done = await prepareWords("kick-1", options(full));
        expect(done).toMatchObject({ ready: 1, failed: 1, message: "the account is full" });
    });
});

describe("the peak of a long chain of clips", () => {
    test("is the one that a look at every stretch between two edges finds", () => {
        const many = Array.from({ length: 80 }, (_, i) => ({
            ...{ atSec: 100 + ((i * 13) % 9), durationSec: 30 + ((i * 7) % 11), views: (i * 31) % 50 },
            ...{ title: "", maker: `viewer${i}` },
        }));
        const edges = [...new Set(many.flatMap((c) => [c.atSec, c.atSec + c.durationSec]))].sort((a, b) => a - b);
        let best = { weight: 0, from: 0, to: 0 };

        for (let i = 0; i + 1 < edges.length; i++) {
            const inside = (edges[i] + edges[i + 1]) / 2;
            const weight = many
                .filter((c) => c.atSec <= inside && c.atSec + c.durationSec >= inside)
                .reduce((sum, c) => sum + 1 + Math.log10(1 + c.views), 0);

            if (weight > best.weight + 1e-9) {
                best = { weight, from: edges[i], to: edges[i + 1] };
            }
        }

        const [group, ...others] = groupViewerClips(many);
        expect(others).toEqual([]);
        expect(group.peakSec).toBeGreaterThanOrEqual(best.from);
        expect(group.peakSec).toBeLessThanOrEqual(best.to);
    });
});
