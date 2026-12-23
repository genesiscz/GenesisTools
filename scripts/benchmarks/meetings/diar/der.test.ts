import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { meetingItemSchema, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import type { SpeakingObservation } from "@genesiscz/utils/transcribe/evidence";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { LineClock } from "../../../../src/meetings/lib/sound-clock";
import { asCallReadings, ownAloneRecord, ownLines, sidesOf } from "../own/arms";
import { orderSentence, unnamedVoices, verdictOf, withoutSound } from "../own/compare";
import { loadMeasured, type PreparedRoom, preparationDigest } from "../room-measurements";
import { collectTruth } from "../truth";
import { audioDigests, taughtBy } from "./cold";
import { derCorpusOf, setBenchRoot } from "./corpus";
import { maxAssignment, scoreDer } from "./der";
import { assembleLedger, conflictTruth, pageRows, peopleByLine, sourceKeyOf, truthOf, truthPart } from "./ledger";
import { askedLines, coverOf, lineOfClip, ownersOf, saidWithin, scoreLines } from "./lines";
import { runNumbers, sameSetup } from "./options";
import { holdsMic, ownCorpus, wavSeconds } from "./own";
import {
    alignToSource,
    analysisMisses,
    changedLines,
    earGate,
    incomparable,
    invalidity,
    type LineResult,
    personConfirmed,
    rehearsalFails,
    rulesKey,
    scoreMeeting,
    unguarded,
} from "./rehearsal";
import { bareRecord, bareSource, replayName, replayOf, requireFreshLabel, settleReplayCopy } from "./replay-copy";
import { formatRttm, parseRttm } from "./rttm";
import { aucOf, bestCutoff, eerOf, pairScores, roundAucs, separationOf } from "./separation";
import type { DerOptions, LineTruth, PersonTruth, SpeakerTurn } from "./types";
import { Voices } from "./voice-cache";
import {
    dumpHearings,
    earGroups,
    groupOwner,
    type HeardLine,
    type HearingDump,
    measureSamples,
    measureWindows,
    offeredGroup,
    type Piece,
    type SAMPLE_GUARDS,
    windowRules,
} from "./windows";

const full: DerOptions = { collar: 0, skipOverlap: false };
const turn = (speaker: string, start: number, end: number): SpeakerTurn => ({ speaker, start, end });
const scratch = () => mkdtempSync(join(tmpdir(), "diar-"));
const writeJson = (file: string, value: unknown) => writeFileSync(file, SafeJSON.stringify(value));

/** A 16 kHz mono 16-bit WAV of silence. */
function wavOf(seconds: number): Buffer {
    const bytes = seconds * 32_000;
    const wav = Buffer.alloc(44 + bytes);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(36 + bytes, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16_000, 24);
    wav.writeUInt32LE(32_000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(bytes, 40);
    return wav;
}

describe("scoreDer", () => {
    it("scores a perfect hypothesis with other labels as zero error", () => {
        const reference = [turn("A", 0, 10), turn("B", 10, 20)];
        const score = scoreDer(reference, [turn("x", 0, 10), turn("y", 10, 20)], full);

        expect(score.der).toBe(0);
        expect(score.total).toBe(20);
        expect(score.mapping).toEqual({ x: "A", y: "B" });
    });

    it("counts speech the hypothesis leaves out as missed", () => {
        const score = scoreDer([turn("A", 0, 10)], [turn("x", 0, 6)], full);

        expect(score.missed).toBeCloseTo(4);
        expect(score.der).toBeCloseTo(0.4);
    });

    it("counts hypothesis speech over silence as false alarm", () => {
        const score = scoreDer([turn("A", 0, 10)], [turn("x", 0, 10), turn("x", 12, 15)], {
            ...full,
            scored: [{ start: 0, end: 20 }],
        });

        expect(score.falseAlarm).toBeCloseTo(3);
        expect(score.missed).toBe(0);
        expect(score.der).toBeCloseTo(0.3);
    });

    it("counts the wrong speaker as confusion after the best mapping", () => {
        // x holds A's 10 s and 4 s of B, so x maps to A and the 4 s are confusion.
        const reference = [turn("A", 0, 10), turn("B", 10, 20)];
        const score = scoreDer(reference, [turn("x", 0, 14), turn("y", 14, 20)], full);

        expect(score.mapping).toEqual({ x: "A", y: "B" });
        expect(score.confusion).toBeCloseTo(4);
        expect(score.der).toBeCloseTo(0.2);
    });

    it("scores both speakers of an overlap, so one voice there misses the other", () => {
        const reference = [turn("A", 0, 10), turn("B", 5, 10)];
        const score = scoreDer(reference, [turn("x", 0, 10)], full);

        expect(score.total).toBe(15);
        expect(score.missed).toBeCloseTo(5);
        expect(score.confusion).toBe(0);
    });

    it("leaves the overlap out when asked", () => {
        const reference = [turn("A", 0, 10), turn("B", 5, 10)];
        const score = scoreDer(reference, [turn("x", 0, 10)], { ...full, skipOverlap: true });

        expect(score.total).toBe(5);
        expect(score.der).toBe(0);
    });

    it("ignores a collar on each side of every reference boundary", () => {
        const reference = [turn("A", 0, 10), turn("B", 10, 20)];
        const hypothesis = [turn("x", 0, 10.2), turn("y", 10.2, 20)];

        expect(scoreDer(reference, hypothesis, full).confusion).toBeCloseTo(0.2);

        const collared = scoreDer(reference, hypothesis, { ...full, collar: 0.25 });
        expect(collared.der).toBe(0);
        // Boundaries at 0, 10 and 20: 0.25 + 0.5 + 0.25 s fall out of 20 s.
        expect(collared.total).toBeCloseTo(19);
    });

    it("scores only inside the UEM", () => {
        const reference = [turn("A", 0, 10)];
        const hypothesis = [turn("x", 0, 10), turn("x", 30, 40)];
        const score = scoreDer(reference, hypothesis, { ...full, scored: [{ start: 0, end: 20 }] });

        expect(score.falseAlarm).toBe(0);
        expect(score.der).toBe(0);
    });

    it("maps one to one, so a second hypothesis label for one person is confusion", () => {
        const reference = [turn("A", 0, 10), turn("A", 20, 30), turn("B", 10, 20)];
        const hypothesis = [turn("x", 0, 10), turn("z", 20, 30), turn("y", 10, 20)];
        const score = scoreDer(reference, hypothesis, full);

        expect(score.hypothesisSpeakers).toBe(3);
        expect(score.confusion).toBeCloseTo(10);
    });

    it("counts a speaker once where its own turns overlap", () => {
        const score = scoreDer([turn("A", 0, 10)], [turn("x", 0, 6), turn("x", 4, 10)], full);

        expect(score.der).toBe(0);
    });
});

describe("maxAssignment", () => {
    it("finds the best total where the greedy pick loses", () => {
        // Greedy takes 9 (row 0, col 0) and is left with 1 + 1; the best is 8 + 8 + 1.
        const weights = [
            [9, 8, 0],
            [8, 0, 0],
            [0, 0, 1],
        ];

        expect(maxAssignment(weights)).toEqual([1, 0, 2]);
    });

    it("leaves a row out when there are more rows than columns", () => {
        expect(maxAssignment([[1], [5], [2]])).toEqual([-1, 0, -1]);
    });
});

describe("scoreLines", () => {
    it("groups a line by the hypothesis speaker covering more than half of it", () => {
        const lines = [
            { person: "P1", fromSec: 0, toSec: 4 },
            { person: "P1", fromSec: 10, toSec: 14 },
            { person: "P2", fromSec: 20, toSec: 24 },
            { person: "P2", fromSec: 30, toSec: 34 },
        ];
        const turns = [turn("a", 0, 15), turn("b", 20, 24), turn("a", 33, 34)];
        const score = scoreLines({ meeting: "m", truth: "ear", diarizer: "d", lines, turns });

        expect(score.uncovered).toBe(1);
        expect(score.groups).toBe(2);
        expect(score.people).toBe(2);
        expect(score.pairPrecision).toBe(1);
        expect(score.pairRecall).toBe(0.5);
        expect(score.onSegments).toBe(0);
    });

    it("scores a line on the time of its words, and on its whole span only when the recorder wrote none", () => {
        // The first line runs 9 s past its words. The second one has no segment. In the third two voices share the words.
        const segments = [
            { startSec: 9, endSec: 11 },
            { startSec: 40, endSec: 42 },
            { startSec: 43, endSec: 45 },
        ];
        const line = (person: string, fromSec: number, toSec: number) => {
            const said = saidWithin({ fromSec, toSec }, segments);
            return { person, fromSec, toSec, ...(said.length ? { said } : {}) };
        };
        const lines = [line("P1", 10, 20), line("P1", 20, 24), line("P2", 40, 50)];
        const turns = [turn("a", 9, 11), turn("a", 20, 23), turn("a", 40, 42), turn("b", 43, 45)];
        const input = { meeting: "m", truth: "ear", diarizer: "d", lines, turns };

        expect(lines[0]!.said).toEqual([{ from: 10, to: 11 }]);
        expect(scoreLines(input)).toMatchObject({ uncovered: 1, onSegments: 2, pairF1: 1 });
        expect(scoreLines({ ...input, time: "span" })).toMatchObject({ uncovered: 2, onSegments: 0, pairF1: 0 });
    });
});

describe("coverOf", () => {
    it("counts the seconds that two turns of one group share once", () => {
        const turns = [
            { group: "x", from: 0, to: 3 },
            { group: "x", from: 1, to: 4 },
        ];
        expect(coverOf({ from: 0, to: 10 }, turns)).toEqual({ group: null, covered: 4 });
        expect(coverOf({ from: 0, to: 7 }, turns)).toEqual({ group: "x", covered: 4 });
    });
});

describe("ownersOf", () => {
    it("gives a group to the person with most of its speech, also when that person wins few of its lines", () => {
        const lines = [
            { index: 0, group: "g", start: 0, end: 15 },
            { index: 1, group: "g", start: 20, end: 26 },
        ];
        const reference = [turn("A", 0, 8), turn("B", 8, 15), turn("B", 20, 26)];
        const owners = ownersOf({ lines, reference });
        expect([...owners.lines]).toEqual([
            [0, "A"],
            [1, "B"],
        ]);
        expect([...owners.groups]).toEqual([["g", "B"]]);
    });
});

describe("askedLines", () => {
    it("plays the seconds a row asks for, and the candidate's own only for a row without times", () => {
        const candidates = [
            { index: 4, fromSec: 60, toSec: 69, micShare: 0.9 },
            { index: 7, fromSec: 30, toSec: 35, micShare: 0.95 },
        ];
        const rows = [{ line: 4, fromSec: 62, toSec: 64 }, { line: 7 }, { line: 9 }];
        expect(askedLines(rows, candidates)).toEqual([
            candidates[1]!,
            { index: 4, fromSec: 62, toSec: 64, micShare: 1 },
        ]);
    });
});

describe("the setup of a diarizer run", () => {
    it("refuses a number that would select nothing, start no worker or drop the collar", () => {
        const plain = { jobs: "2", collar: "0" };
        expect(runNumbers(plain)).toEqual({ jobs: 2, collar: 0 });
        expect(runNumbers({ limit: "0", jobs: "1", collar: "0.25", "max-voices": "4" })).toEqual({
            limit: 0,
            jobs: 1,
            collar: 0.25,
            maxVoices: 4,
        });
        for (const wrong of [
            { limit: "abc" },
            { jobs: "abc" },
            { jobs: "0" },
            { collar: "abc" },
            { collar: "-1" },
            { "max-voices": "2.5" },
        ]) {
            expect(() => runNumbers({ ...plain, ...wrong })).toThrow(`--${Object.keys(wrong)[0]}`);
        }
    });

    it("resumes an item only under the same commit, diarizer and roster bound", () => {
        const saved = { commit: "a1", diarizer: "global", maxVoices: 2 };
        expect(sameSetup(saved, { ...saved })).toBe(true);
        expect(sameSetup(saved, { ...saved, maxVoices: 4 })).toBe(false);
        expect(sameSetup(saved, { commit: "a1", diarizer: "global" })).toBe(false);
        expect(sameSetup(saved, { ...saved, diarizer: "recording" })).toBe(false);
        expect(sameSetup(saved, { ...saved, commit: "b2" })).toBe(false);
    });

    it("gives no DER on the own corpus, which has truth on single lines only", () => {
        expect(derCorpusOf("ami-sdm").id).toBe("ami-sdm");
        expect(() => derCorpusOf("own")).toThrow("run.ts lines");
    });
});

describe("the own corpus", () => {
    const pieces = [{ sha256: "s1", offsetMs: 0, channel: 0 as const }];

    it("keeps a WAV only when it was cut whole from the same channel of the same recordings", () => {
        const dir = scratch();
        writeFileSync(join(dir, "mic.wav"), wavOf(2));
        expect(holdsMic(dir, pieces)).toBe(false);
        writeJson(join(dir, "mic.json"), { seconds: 2, pieces });
        expect(holdsMic(dir, pieces)).toBe(true);
        expect(holdsMic(dir, [{ ...pieces[0]!, channel: 1 }])).toBe(false);
        expect(holdsMic(dir, [{ ...pieces[0]!, sha256: "s2" }])).toBe(false);
        expect(holdsMic(dir, [{ ...pieces[0]!, offsetMs: 500 }])).toBe(false);
        writeFileSync(join(dir, "mic.wav"), wavOf(1));
        expect(holdsMic(dir, pieces)).toBe(false);
    });

    it("reads the length of a WAV from its head", () => {
        const file = join(scratch(), "a.wav");
        // The header names 60 s, and the file ends after the head: the samples are never needed.
        writeFileSync(file, wavOf(60).subarray(0, 4096));
        expect(wavSeconds(file)).toBe(60);
    });

    it("holds the meetings of the last prepare, never every folder that is still there", async () => {
        const root = scratch();
        for (const id of ["2026-01-01_a", "2026-01-02_b"]) {
            mkdirSync(join(root, "own", id), { recursive: true });
            writeFileSync(join(root, "own", id, "mic.wav"), wavOf(1));
            const line = { line: 0, person: "P1", fromSec: 0, toSec: 1, micShare: 1 };
            writeJson(join(root, "own", id, "lines.json"), { id, people: 1, lines: [line] });
        }

        setBenchRoot(root);
        expect(ownCorpus.items("test")).rejects.toThrow("prepare --corpus own");
        writeJson(join(root, "own", "manifest.json"), { meetings: ["2026-01-02_b"] });
        expect((await ownCorpus.items("test")).map((item) => item.id)).toEqual(["2026-01-02_b"]);
    });
});

describe("a cold voice library", () => {
    it("leaves out a sample of the same sound, also when its record names no parent", () => {
        const digests = audioDigests({
            audio: {
                sources: { wispr: { path: "/a", sha256: "whole", pieces: [{ sha256: "piece" }] } },
            },
        } as unknown as Parameters<typeof audioDigests>[0]);
        const scored = { meeting: "m", digests };
        const sample = (meeting: string, rootMeeting: string, sourceSha: string) =>
            taughtBy({ meeting, sourceSha, source: { rootMeeting } }, scored);
        expect(sample("other", "other", "elsewhere")).toBe(false);
        expect(sample("copy", "copy", "whole")).toBe(true);
        expect(sample("copy", "copy", "piece")).toBe(true);
        expect(sample("m", "m", "elsewhere")).toBe(true);
        expect(sample("part", "m", "elsewhere")).toBe(true);
    });
});

describe("the vector cache", () => {
    const setup = () => {
        const dir = scratch();
        const audio = join(dir, "a.wav");
        writeFileSync(audio, wavOf(1));
        const calls = { embedded: 0, read: 0 };
        const open = (model = "model-1") =>
            new Voices({
                audio,
                cache: join(dir, "cache", "a"),
                read: () => {
                    calls.read += 1;
                    return new Float32Array(10 * 16_000);
                },
                embedder: {
                    model,
                    embed: (samples) => {
                        calls.embedded += 1;
                        return samples.length < 2 * 16_000 ? { unavailable: "quiet" } : { embedding: [0.5, 0.25] };
                    },
                },
            });
        return { audio, calls, open };
    };
    const quiet = { start: 0, end: 1 };
    const spoken = { start: 1, end: 4 };

    it("keeps a span without a vector without one after a reload", () => {
        const { calls, open } = setup();
        const first = open();
        expect([first.vector(quiet), first.vector(spoken)]).toEqual([undefined, [0.5, 0.25]]);
        expect(first.save()).toBe(2);
        const again = open();
        expect([again.vector(quiet), again.vector(spoken)]).toEqual([undefined, [0.5, 0.25]]);
        expect(calls.embedded).toBe(2);
    });

    it("embeds again when another model or another audio file made the saved vectors", () => {
        const { audio, calls, open } = setup();
        const first = open();
        first.vector(spoken);
        first.save();
        open("model-2").vector(spoken);
        expect(calls.embedded).toBe(2);
        utimesSync(audio, 1, 1);
        open().vector(spoken);
        expect(calls.embedded).toBe(3);
    });

    it("lets the decoded audio go when it saves", () => {
        const { calls, open } = setup();
        const voices = open();
        voices.vector(quiet);
        voices.vector(spoken);
        expect(calls.read).toBe(1);
        voices.save();
        voices.vector({ start: 5, end: 8 });
        expect(calls.read).toBe(2);
    });
});

describe("room measurements", () => {
    const line = { person: "P1", label: "L1", fromSec: 0, toSec: 2, micShare: 1, piece: 0, said: [] };
    const prepared: PreparedRoom = {
        id: "m",
        date: "2026-01-01",
        source: "record:m",
        truthLines: 2,
        people: 1,
        pieces: [],
        sides: { room: 2, call: 0, between: 0, unmeasured: 0 },
        roomMinShare: 0.85,
        lines: [0, 1].map((index) => ({ ...line, index, fromSample: 0, toSample: 32_000 })),
    };
    const matrix = [
        [1, 0.5],
        [0.5, 1],
    ];
    const cosines = { early: matrix, middle: matrix, late: matrix, weMiddle: matrix };
    const measured = (preparation: string, run: object) => {
        const dir = scratch();
        writeJson(join(dir, "m.prepared.json"), prepared);
        writeJson(join(dir, "m.embed.json"), { preparation, cosines });
        writeJson(join(dir, "m.global.json"), { preparation, groups: ["G1", null], speechSec: [2, 0], runs: [run] });
        return loadMeasured(dir, "m");
    };

    it("reads the measurements of the lines that are prepared now", () => {
        const loaded = measured(preparationDigest(prepared), { piece: 0, kind: "ok" });
        expect(loaded).toMatchObject({ meeting: { usable: [0, 1], short: new Set([1]) } });
    });

    it("refuses the measurements of another preparation, whose positions name other lines", () => {
        const older = preparationDigest({ ...prepared, roomMinShare: 0.8 });
        expect(measured(older, { piece: 0, kind: "ok" })).toEqual({
            reason: "measured on another preparation, measure again: embed, global",
        });
    });

    it("says why a meeting with an unread piece has no score, and does not throw", () => {
        const run = { piece: 0, kind: "unavailable", reason: "worker gone" };
        expect(measured(preparationDigest(prepared), run)).toEqual({
            reason: "global piece 0 unavailable (worker gone)",
        });
        expect(loadMeasured(scratch(), "m")).toEqual({ reason: "not measured: prepared, embed, global" });
    });
});

describe("lineOfClip", () => {
    const spans = [
        { index: 236, fromSec: 1846, toSec: 1865 },
        { index: 237, fromSec: 1865, toSec: 1890 },
        { index: 407, fromSec: 3237, toSec: 3243 },
        { index: 408, fromSec: 3243, toSec: 3250 },
    ];

    it("names the line that holds the clip, whatever number an older transcript gave it", () => {
        expect(lineOfClip(spans, { fromSec: 1872, toSec: 1877 })).toBe(237);
        expect(lineOfClip(spans, { fromSec: 3239, toSec: 3244 })).toBe(407);
    });

    it("names no line for a clip that two lines share or that no line holds", () => {
        expect(lineOfClip(spans, { fromSec: 3240, toSec: 3246 })).toBeUndefined();
        expect(lineOfClip(spans, { fromSec: 100, toSec: 105 })).toBeUndefined();
        expect(lineOfClip(spans, { fromSec: 1872, toSec: 1872 })).toBeUndefined();
    });
});

describe("rttm", () => {
    it("round-trips turns", () => {
        const turns = [turn("A", 0.5, 1.25), turn("B", 2, 3)];

        expect(parseRttm(formatRttm("f1", turns)).get("f1")).toEqual(turns);
    });
});

describe("truth by origin", () => {
    const row = (line: number, source: LineTruth["source"], extra: Partial<LineTruth> = {}): LineTruth => ({
        meeting: "m",
        line,
        fromSec: line,
        toSec: line + 1,
        person: "Alice Example",
        source,
        origin: "test",
        side: "room",
        ...extra,
    });
    const truth = truthOf(
        {
            version: 1,
            builtAt: "",
            conflicts: [],
            duplicates: [],
            lines: [
                row(0, "record", { answerLines: 6 }),
                row(0, "page"),
                row(1, "record", { answerLines: 6 }),
                row(2, "record", { answerLines: 1 }),
                row(3, "record"),
                row(4, "listening"),
                row(5, "page", { person: "several" }),
            ],
        },
        "m"
    );

    it("calls a line that a person heard ear truth, also when the record names it too", () => {
        expect([...truthPart(truth, "ear").keys()]).toEqual([0, 4]);
        expect([...truthPart(truth, "record").keys()]).toEqual([1, 2, 3]);
    });

    it("calls a record line strong only when its answer named that line alone", () => {
        expect([...truthPart(truth, "one-line").keys()]).toEqual([2]);
        expect(truth.get(3)?.strong).toBe(false);
    });

    it("calls two ear answers that name different people for one line a conflict, not truth", () => {
        const rows = [
            row(0, "listening"),
            row(0, "listening", { person: "Bob Example" }),
            row(1, "listening"),
            row(1, "page", { person: "several" }),
            row(2, "listening"),
            row(2, "listening"),
        ];
        const ledger = assembleLedger(rows, "");
        expect(ledger.conflicts.map((one) => one.line)).toEqual([0, 1]);
        // A ledger written before this rule lists no conflict: its rows still say it.
        const older = { ...ledger, conflicts: [], duplicates: [] };
        expect([...truthOf(older, "m").keys()]).toEqual([2]);
        expect([...conflictTruth(older, "m")]).toEqual([
            [0, { person: "Alice Example", kind: "ear", strong: true }],
            [1, { person: "Alice Example", kind: "ear", strong: true }],
        ]);
    });

    it("keeps a line in ear truth when only the record names another person, and never takes the record's name back", () => {
        const bob = { person: "Bob Example" };
        const ledger = assembleLedger(
            [
                row(0, "record", bob),
                row(0, "page"),
                row(1, "record", bob),
                row(1, "page", { person: "several" }),
                row(2, "record", bob),
                row(2, "listening", { person: "someone-else" }),
                row(3, "record", bob),
                row(3, "listening"),
                row(3, "page", bob),
            ],
            ""
        );
        expect(ledger.conflicts.map((one) => [one.line, one.rows.length])).toEqual([[3, 3]]);
        expect([...truthOf({ ...ledger, duplicates: [] }, "m")]).toEqual([
            [0, { person: "Alice Example", kind: "ear", strong: true }],
        ]);
    });

    it("keeps a meeting whose rows are all refused as judged, so nobody takes its truth from the record", () => {
        const lines = [
            row(0, "record", { person: "Bob Example" }),
            row(0, "page", { person: "several" }),
            row(1, "listening"),
            row(1, "page", { person: "Bob Example" }),
            row(0, "page", { meeting: "n" }),
        ];
        const people = peopleByLine({ version: 1, builtAt: "", conflicts: [], duplicates: [], lines });
        expect(people.get("m")).toEqual(new Map());
        expect(people.get("n")).toEqual(new Map([[0, "Alice Example"]]));
        expect(people.has("o")).toBe(false);
    });

    it("keeps two recordings apart when two providers use one meeting id", () => {
        const record = (id: string, sources: object) => ({ id, sources }) as Parameters<typeof sourceKeyOf>[0];
        const keys = [
            record("a", { wisprflow: { meetingId: "1" } }),
            record("b", { wisprflow: { meetingId: "1" } }),
            record("c", { spellar: { meetingId: "1" } }),
            record("1", {}),
        ].map(sourceKeyOf);
        expect(keys[0]).toBe(keys[1]!);
        expect(new Set(keys).size).toBe(3);
    });

    it("takes the side of a page answer from its export, and never guesses it", () => {
        const file = join(mkdtempSync(join(tmpdir(), "page-rows-")), "answers.json");
        const answers = ["room", "call", undefined, "elsewhere"].map((side, line) => ({
            meeting: "m",
            line,
            from: line * 10,
            to: line * 10 + 5,
            answer: "Alice Example",
            ...(side ? { side } : {}),
        }));
        writeFileSync(file, SafeJSON.stringify({ check: "room-truth-v1", answers }));
        const lines = new TranscriptLines(
            answers.map(({ from }) => ({ speaker: "Speaker 1", text: "words", startSec: from }))
        );
        const unmatched: string[] = [];
        const rows = pageRows({ file, opened: new Map([["m", { lines }]]), canonical: (name) => name, unmatched });
        expect(unmatched).toEqual([]);
        expect(rows.map((one) => one.side)).toEqual(["room", "call", "unknown", "unknown"]);
    });

    it("keeps how many lines the answer named, also those a later answer named again", () => {
        const entries = [0, 10, 20].map((startSec) => ({ speaker: "Speaker 1", text: "words", startSec }));
        const item = (id: string, fromSec: number, speaker: string, token: string) =>
            meetingItemSchema.parse({
                id,
                kind: "speaker-range",
                status: "confirmed",
                label: "Speaker 1",
                fromSec,
                toSec: fromSec,
                speaker,
                rules: [],
                suggestedAt: "2026-01-01T00:00:00.000Z",
                decidedAt: `2026-01-02T00:00:0${token}.000Z`,
                decision: { token, previous: { status: "suggested" }, actor: { kind: "window" } },
            });
        const record = {
            items: [
                item("i1", 0, "Alice Example", "1"),
                item("i2", 10, "Alice Example", "1"),
                item("i3", 10, "Bob Example", "2"),
            ],
            speakers: { labels: {} },
        };
        const copied = meetingItemSchema.parse({
            ...item("i4", 20, "Alice Example", "1"),
            status: "suggested",
            decision: undefined,
            rules: ["user"],
            evidence: { propagatedFrom: "i1" },
        });
        record.items.push(copied);
        const lines = new TranscriptLines(entries);
        const found = collectTruth({ record, lines, relayed: new Set() }).truth;
        expect(found.get(0)).toMatchObject({ speaker: "Alice Example", answer: "1", answerLines: 2 });
        expect(found.get(1)).toMatchObject({ speaker: "Bob Example", answer: "2", answerLines: 1 });
        // Nobody decided the line that a copied answer names.
        expect(found.has(2)).toBe(false);
    });
});

describe("a bare source copy", () => {
    it("keeps the user's own name and the words, and gives everybody else a number", () => {
        const { meeting, evidence } = bareSource({
            meeting: {
                sourceMeetingId: "s1",
                title: "Weekly",
                start: "2026-01-01T10:00:00.000Z",
                participants: [
                    { name: "Alice Doe", self: true, from: ["source"] },
                    { name: "Bob Stone", from: ["source"] },
                ],
                speakers: [{ speakerId: 2, name: "Bob Stone" }],
                transcript: [
                    { startSec: 1, speaker: "Bob Stone", text: "Hello." },
                    { startSec: 2, speaker: "Alice Doe", text: "Hi." },
                    { startSec: 3, speaker: "Bob Stone", text: "Bye." },
                ],
                calendar: { from: "source", title: "Weekly", attendees: ["Bob Stone"] },
                folders: [],
            },
            evidence: {
                selfName: "Alice Doe",
                segments: [],
                speaking: [{ tSec: 1, speaking: ["Bob Stone"] }],
                participants: [{ name: "Bob Stone", from: ["source"] }],
                files: [],
            },
        });
        expect(meeting.transcript.map((line) => [line.speaker, line.text])).toEqual([
            ["Speaker 1", "Hello."],
            ["Alice Doe", "Hi."],
            ["Speaker 1", "Bye."],
        ]);
        expect(SafeJSON.stringify({ meeting, evidence })).not.toContain("Bob");
        expect(evidence?.selfName).toBe("Alice Doe");
    });
});

describe("a bare record", () => {
    it("names nobody who was in the call", () => {
        const record = meetingRecordSchema.parse({
            ...{ id: "m", version: 1, title: "Weekly", start: "2026-01-01T10:00:00.000Z" },
            ...{ createdBy: "new", createdAt: "2026-01-01T10:00:00.000Z", updatedAt: "2026-01-01T10:00:00.000Z" },
            participants: [{ name: "Bob Stone", from: ["source"] }],
            attendance: { from: "teams", people: [{ name: "Bob Stone", fromSec: 0, toSec: 9 }] },
            sections: [{ fromSec: 0, toSec: 9, present: ["Bob Stone"] }],
            evidence: { indicator: [{ tSec: 1, speaking: ["Bob Stone"] }] },
        });
        expect(SafeJSON.stringify(record)).toContain("Bob Stone");
        expect(SafeJSON.stringify(bareRecord(record))).not.toContain("Bob Stone");
    });
});

describe("the results of a label", () => {
    it("come from one run: a folder that already holds results is refused", () => {
        const dir = scratch();
        expect(() => requireFreshLabel(join(dir, "new"))).not.toThrow();
        expect(() => requireFreshLabel(dir)).not.toThrow();
        writeJson(join(dir, "b.json"), {});
        expect(() => requireFreshLabel(dir)).toThrow("--label");
    });

    it("are never read from the replays of a label that only starts the same", () => {
        expect(replayOf(replayName("base", 12), "base")).toBe(true);
        expect(replayOf(replayName("base-x", 0), "base")).toBe(false);
        expect(replayOf(replayName("base-1", 0), "base")).toBe(false);
        expect(replayOf(replayName("base-1", 0), "base-1")).toBe(true);
    });
});

describe("the copy of a replay", () => {
    const settle = async (input: { saved: boolean; keep: boolean; fails?: string }) => {
        const asked: string[] = [];
        const settled = await settleReplayCopy({
            replay: "/private/tmp/example/meeting-replay-a-0",
            saved: input.saved,
            keep: input.keep,
            remove: async (replay) => {
                asked.push(replay);
                if (input.fails) {
                    throw new Error(input.fails);
                }
            },
        });
        return {
            ...settled,
            asked: asked.length,
            path: settled.text.includes("/private/tmp/example/meeting-replay-a-0"),
        };
    };

    it("goes when the result is saved", async () => {
        expect(await settle({ saved: true, keep: false })).toMatchObject({ removed: true, asked: 1 });
    });

    it("stays, with its path printed, when the run failed or the caller keeps it", async () => {
        const stays = { removed: false, asked: 0, path: true };
        expect(await settle({ saved: false, keep: false })).toMatchObject(stays);
        expect(await settle({ saved: true, keep: true })).toMatchObject(stays);
    });

    it("never fails the run when the clean-up fails", async () => {
        const settled = await settle({ saved: true, keep: false, fails: "no space" });
        expect(settled).toMatchObject({ removed: false, asked: 1, path: true });
        expect(settled.text).toContain("no space");
    });
});

describe("rehearsal rules", () => {
    it("refuses a change on ear truth alone: a new wrong name, or a right name that is gone", () => {
        const before = { lines: 120, right: 80, wrong: 2, guessRight: 22, guessWrong: 6 };
        expect(earGate({ before, after: { ...before, guessRight: 40 } })).toEqual([]);
        expect(earGate({ before, after: { ...before, right: 82, guessRight: 20 } })).toEqual([]);
        expect(earGate({ before, after: { ...before, wrong: 3, guessWrong: 5 } })).toHaveLength(1);
        expect(earGate({ before, after: { ...before, guessWrong: 7 } })).toHaveLength(1);
        expect(earGate({ before, after: { ...before, guessRight: 21 } })).toHaveLength(1);
    });

    it("refuses a label that compared nothing, and names the meetings without an ear line", () => {
        const none = { lines: 0, right: 0, wrong: 0, guessRight: 0, guessWrong: 0 };
        expect(earGate({ before: none, after: none })).toEqual(["no line of ear truth, so nothing was compared"]);
        expect(unguarded({ a: { lines: 3 }, b: none })).toEqual(["b"]);
    });

    it("refuses to compare a replay that heard no recording, failed, or has no twin", () => {
        const heard = { unavailable: [] };
        expect(incomparable({ before: { a: heard, b: heard }, after: { a: heard, b: heard } })).toEqual([]);
        expect(incomparable({ before: { a: heard }, after: { a: { unavailable: ["source unreadable"] } } })).toEqual([
            "after a: source unreadable",
        ]);
        expect(incomparable({ before: { a: { failed: "no space", unavailable: [] } }, after: { a: heard } })).toEqual([
            "before a: no space",
        ]);
        expect(incomparable({ before: { a: heard, b: heard }, after: { a: heard } })).toEqual(["after b: no replay"]);
        expect(incomparable({ before: { a: heard }, after: { a: heard, b: heard } })).toEqual(["before b: no replay"]);
    });

    it("refuses to compare two stores: a sample without its recording, or far fewer other meetings", () => {
        const of = (extra: object) => ({ a: { unavailable: [], ...extra } });
        expect(incomparable({ before: of({ homeless: 1 }), after: of({ homeless: 1 }) })).toEqual([]);
        expect(incomparable({ before: of({}), after: of({ homeless: 1 }) })).toEqual([
            "a: voice samples whose recording the store lacks, 0 before and 1 after",
        ]);
        expect(incomparable({ before: of({ otherMeetings: 100 }), after: of({ otherMeetings: 104 }) })).toEqual([]);
        expect(incomparable({ before: of({}), after: of({ otherMeetings: 6 }) })).toEqual([]);
        expect(incomparable({ before: of({ otherMeetings: 100 }), after: of({ otherMeetings: 6 }) })).toEqual([
            "a: other meetings in the store, 100 before and 6 after",
        ]);
    });

    const line = (index: number, shown: string | null, disposition: LineResult["disposition"]): LineResult => ({
        line: index,
        from: index,
        to: index + 1,
        name: shown,
        disposition,
        shown,
    });

    it("counts a confirmed line or one a person decided as confirmed by a person", () => {
        expect(personConfirmed({ disposition: "confirmed" })).toBe(true);
        expect(personConfirmed({ disposition: "mixed", authority: "direct" })).toBe(true);
        expect(personConfirmed({ disposition: "supported", authority: "automatic" })).toBe(false);
        expect(personConfirmed({ disposition: "guess" })).toBe(false);
    });

    it("lists only person-confirmed lines whose shown name changed", () => {
        const before = [
            line(0, "Alice Example", "confirmed"),
            line(1, "Bob Example", "confirmed"),
            line(2, "Alice Example", "supported"),
            line(3, "Bob Example", "confirmed"),
            line(4, "alice example", "confirmed"),
        ];
        const after = [
            line(0, "Alice Example", "confirmed"),
            line(1, "Alice Example", "confirmed"),
            line(2, "Bob Example", "supported"),
            line(3, null, "unknown"),
            line(4, "Alice Example", "confirmed"),
        ];

        expect(changedLines({ before, after })).toEqual([1, 3]);
    });

    it("lists a confirmed line whose later piece got another name, or whose pieces are more or fewer", () => {
        const pieces = (index: number, segments: Array<string | null>): LineResult => ({
            ...line(index, "Alice Example", "confirmed"),
            segments,
        });
        const two = ["Alice Example", "Bob Example"];
        const before = [pieces(0, two), pieces(1, two), pieces(2, two), line(3, "Alice Example", "confirmed")];
        const after = [
            pieces(0, ["Alice Example", "Carol Example"]),
            pieces(1, [...two, null]),
            pieces(2, ["alice example", "Bob Example"]),
            pieces(3, two),
        ];
        expect(changedLines({ before, after })).toEqual([0, 1, 3]);
    });

    it("fails when a meeting is invalid and when a confirmed line changed", () => {
        expect(rehearsalFails({ invalid: 0, changed: 0 })).toBe(false);
        expect(rehearsalFails({ invalid: 1, changed: 0 })).toBe(true);
        expect(rehearsalFails({ invalid: 0, changed: 1 })).toBe(true);
    });

    it("scores every piece of a line: one wrong name makes the line wrong", () => {
        const score = (one: LineResult) => {
            const tally = scoreMeeting({
                lines: [one],
                truth: new Map([[0, "Alice Example"]]),
                roster: ["Alice Example", "Bob Example"],
                canonical: (name) => name,
            });
            const { none, right, wrong, guessRight, guessWrong } = tally;
            return { none, right, wrong, guessRight, guessWrong };
        };
        const none = { none: 0, right: 0, wrong: 0, guessRight: 0, guessWrong: 0 };
        const guess = line(0, "[Alice Example: 60 %]", "guess");
        expect(score(guess)).toEqual({ ...none, none: 1, guessRight: 1 });
        expect(score({ ...guess, segments: [guess.shown, "[Bob Example: 70 %]"] })).toEqual({
            ...none,
            none: 1,
            guessWrong: 1,
        });
        const named = line(0, "Alice Example", "supported");
        expect(score({ ...named, segments: [named.shown, "Bob Example"] })).toEqual({ ...none, wrong: 1 });
        expect(score({ ...named, segments: [named.shown, null, "[Person 2]"] })).toEqual({ ...none, right: 1 });
        expect(score(line(0, "Speaker 1", "source"))).toEqual({ ...none, none: 1 });
        expect(score(line(0, "Bob Example", "source"))).toEqual({ ...none, wrong: 1 });
        expect(score(line(0, "Meeting room", "source"))).toEqual({ ...none, none: 1 });
    });

    it("marks a run invalid when the recording analysis did not run or the finish failed", () => {
        const reasons = ["Recording analysis unavailable (native worker unavailable). No acoustic group was inferred."];

        expect(analysisMisses(reasons)).toBe(1);
        expect(analysisMisses(["Two questions stay open."])).toBe(0);
        expect(invalidity({ analysis: 1, observedBefore: true })).toBe("the recording analysis did not run");
        expect(invalidity({ failed: "child exited 1", analysis: 0, observedBefore: false })).toContain("failed");
        expect(invalidity({ analysis: 0, observedBefore: false })).toContain("--record as-is");
        expect(invalidity({ analysis: 0, observedBefore: true })).toBeUndefined();
    });

    it("aligns corrected lines back to raw lines when a correction merged two and an answer split one", () => {
        const raw = [{ startSec: 0 }, { startSec: 2 }, { startSec: 4 }, { startSec: 6 }, {}];
        // Raw lines 0 and 1 merged into one; raw line 2 split in two pieces.
        const observed = [{ from: 0 }, { from: 4 }, { from: 5 }, { from: 6 }];

        expect(alignToSource({ raw, observed })).toEqual([0, 0, 1, 3, undefined]);
        expect(
            alignToSource({ raw: [{ startSec: 1 }, { startSec: 1 }], observed: [{ from: 1 }, { from: 1 }] })
        ).toEqual([0, 1]);
    });

    it("keys open questions by their sorted rule set", () => {
        expect(rulesKey({ rules: ["voice-group", "acoustic"] })).toBe("acoustic+voice-group");
        expect(rulesKey({ rules: [] })).toBe("none");
    });
});

describe("sample windows", () => {
    const clean = (from: number, to: number, group: string): Piece => [from, to, "clean", group, "speech"];
    const heard = (line: number, pieces: Piece[], extra: Partial<HeardLine> = {}): HeardLine => {
        const groups = new Set(pieces.flatMap((piece) => (piece[3] ? piece[3].split("+") : [])));
        return {
            line,
            side: "mic",
            kind: groups.size === 1 ? "single" : "multiple",
            verified: true,
            ...(groups.size === 1 ? { single: [...groups][0] } : {}),
            cleanWindow: false,
            pieces,
            ...extra,
        };
    };
    const dump: HearingDump = {
        meeting: "2026-01-02_03-04-invented-title",
        sampler: "exclusive-turn",
        rate: 16_000,
        lines: [
            heard(0, [clean(0, 32_000, "g1")], { cleanWindow: true }),
            heard(1, [clean(0, 40_000, "g1"), clean(40_000, 44_000, "g2")]),
            heard(2, [[0, 1600, "uncertain", "", ""], clean(1600, 33_600, "g2")]),
            heard(3, [clean(0, 32_000, "g1"), clean(32_000, 34_000, "g2")]),
            heard(4, [clean(0, 32_000, "g3")], { cleanWindow: true }),
            heard(5, [clean(0, 32_000, "g1")], { refusal: "opposite-speech" }),
            heard(6, [clean(0, 32_000, "g1")], { kind: "echo" }),
        ],
    };

    it("offers the part of a line in which the other side is silent, and never the whole line", () => {
        const [whole, part] = windowRules(["exclusive-turn", "dominant-stretch"], false).map((rule) => rule.sampler);
        const pieces = [clean(0, 40_000, "g1"), clean(40_000, 44_000, "g2")];
        const spoken = { refusal: "opposite-speech" };
        const replay = { rate: 16_000, replayed: "dominant-stretch" };
        expect(offeredGroup({ line: heard(7, pieces, spoken), sampler: part!, ...replay })).toBeUndefined();
        const silent = heard(7, pieces, { ...spoken, cleanWindow: true });
        expect(offeredGroup({ line: silent, sampler: part!, ...replay })).toBe("g1");
        const single = heard(8, [clean(0, 32_000, "g1")], { ...spoken, cleanWindow: true });
        expect(offeredGroup({ line: single, sampler: whole!, ...replay })).toBeUndefined();
    });

    const ear = (person: string): PersonTruth => ({ person, kind: "ear", strong: true });
    const truth = new Map<number, PersonTruth>([
        [0, ear("Alice")],
        [1, ear("Alice")],
        [2, ear("Bob")],
        [3, { person: "Bob", kind: "record", strong: true }],
        [4, ear("Carol")],
        [5, { person: "Bob", kind: "record", strong: false }],
    ]);

    it("gives a voice group the ear-named person with most of its exclusive seconds, without the judged line", () => {
        const ownerOf = groupOwner(dump, truth);
        expect(ownerOf("g1")).toEqual({ person: "Alice", share: 1 });
        expect(ownerOf("g2")).toEqual({ person: "Bob", share: 32_000 / 36_000 });
        expect(ownerOf("g2", 2)).toEqual({ person: "Alice", share: 1 });
        expect(ownerOf("g3", 4)).toBeUndefined();
    });

    it("takes two spellings of one person as one person", () => {
        const [present] = windowRules(["exclusive-turn"], false);
        const spelled = new Map([
            [0, ear("Bob Example")],
            [5, ear("Example Bob (QT)")],
            [1, ear("Carol Example")],
        ]);
        const lines = [heard(0, [clean(0, 32_000, "g1")]), heard(5, [clean(0, 32_000, "g1")])];
        const judged = measureWindows({ dump: { ...dump, lines }, truth: spelled, ...present!, replayed: false });
        expect(judged.truth.ear).toEqual({ accepted: 2, right: 2, wrong: 0, unjudged: 0 });
        // Together the two spellings hold more of the voice than Carol.
        const mixed = { ...dump, lines: [...lines, heard(1, [clean(0, 48_000, "g1")])] };
        expect(groupOwner(mixed, spelled)("g1")).toEqual({ person: "Bob Example", share: 64_000 / 112_000 });
        expect(earGroups(mixed, spelled)).toMatchObject([{ lines: 3, people: 2, first: 2 }]);
    });

    it("counts the lines each rule accepts, and judges ear truth and record truth apart", () => {
        const [present, stretch] = windowRules(["exclusive-turn", "dominant-stretch"], false);
        const none = { accepted: 0, right: 0, wrong: 0, unjudged: 0 };
        expect(measureWindows({ dump, truth, ...present!, replayed: true })).toEqual({
            sampler: "exclusive-turn",
            meeting: "2026-01-02_03-04",
            lines: 7,
            accepted: 2,
            truth: { ear: { accepted: 2, right: 1, wrong: 0, unjudged: 1 }, record: none, "one-line": none },
            mixed: 0,
            replay: 2,
        });
        expect(measureWindows({ dump, truth, ...stretch!, replayed: false })).toMatchObject({
            accepted: 5,
            truth: {
                ear: { accepted: 4, right: 2, wrong: 1, unjudged: 1 },
                record: { accepted: 1, right: 0, wrong: 1, unjudged: 0 },
                "one-line": { accepted: 1, right: 0, wrong: 1, unjudged: 0 },
            },
            mixed: 0,
        });
        expect(windowRules([], true).map((rule) => rule.name)).toContain("dominant-stretch 70 % 1.0 s");
    });

    it("offers no sample of an answered line when the ear-named lines or the answers give its voice to another", () => {
        const row = (line: number, source: LineTruth["source"], person: string, answer?: string): LineTruth => ({
            meeting: dump.meeting,
            line,
            fromSec: line,
            toSec: line + 1,
            person,
            source,
            origin: "test",
            ...(answer ? { answer, answerLines: 1 } : {}),
        });
        const samples = (lines: LineTruth[], guard: (typeof SAMPLE_GUARDS)[number]) => {
            const ledger = { version: 1, builtAt: "", conflicts: [], duplicates: [], lines } as const;
            const [stretch] = windowRules(["dominant-stretch"], false);
            return measureSamples({ dump, ledger, sampler: stretch!.sampler, guard });
        };
        // Lines 0, 1 and 3 are the voice g1. The person heard line 0 is Alice; an answer names line 3 Bob.
        const byEar = [row(0, "page", "Alice"), row(3, "record", "Bob", "a")];
        const none = { accepted: 0, right: 0, wrong: 0, unjudged: 0, refused: 0 };
        expect(samples(byEar, "none")).toEqual({ ...none, accepted: 1, wrong: 1 });
        expect(samples(byEar, "answers")).toEqual({ ...none, accepted: 1, wrong: 1 });
        expect(samples(byEar, "ear, answers")).toEqual({ ...none, refused: 1 });
        const byAnswers = [
            row(0, "record", "Alice", "a"),
            row(1, "record", "Alice", "b"),
            row(3, "record", "Bob", "c"),
        ];
        expect(samples(byAnswers, "answers")).toEqual({ ...none, accepted: 2, unjudged: 2, refused: 1 });
        expect(earGroups(dump, truth)).toEqual([{ group: "g1", lines: 2, people: 1, first: 2, share: 1 }]);
    });

    it("keeps the report's intervals and refusals under short group ids", () => {
        const group = "f".repeat(64);
        const result = dumpHearings({
            meeting: "m",
            sampler: "exclusive-turn",
            hearings: [
                {
                    index: 3,
                    fromSec: 1,
                    toSec: 3,
                    side: "call",
                    verified: true,
                    kind: "single",
                    digest: "d",
                    samples: 32_000,
                    group,
                    window: { fromSec: 1, toSec: 3, group },
                    cleanWindow: "key",
                    intervals: [
                        { fromSample: 0, toSample: 32_000, reason: "clean", masks: ["speech"], groups: [group] },
                    ],
                    share: 1,
                    seconds: 2,
                },
            ],
        });
        expect(result.lines).toEqual([
            {
                line: 3,
                side: "call",
                kind: "single",
                verified: true,
                single: "g1",
                window: "g1",
                cleanWindow: true,
                pieces: [[0, 32_000, "clean", "g1", "speech"]],
            },
        ]);
    });
});

describe("embedding separation", () => {
    it("gives AUC 1 and EER 0 when every same-person cosine is above every different-person cosine", () => {
        expect(aucOf([0.9, 0.8], [0.5, 0.4, 0.3])).toBe(1);
        expect(eerOf([0.9, 0.8], [0.5, 0.4, 0.3])).toBe(0);
    });

    it("counts a tie half and an inverted pair as zero", () => {
        // 0.5 against 0.5 is half, 0.5 against 0.7 is zero, 0.9 beats both: (0.5 + 0 + 1 + 1) / 4.
        expect(aucOf([0.9, 0.5], [0.5, 0.7])).toBeCloseTo(0.625);
        expect(aucOf([], [0.5])).toBeNull();
    });

    it("finds the equal error rate where the missed and accepted shares meet", () => {
        // At the threshold 0.6 one of four same pairs is missed and one of four different pairs is accepted.
        expect(eerOf([0.9, 0.8, 0.7, 0.4], [0.65, 0.5, 0.3, 0.2])).toBeCloseTo(0.25);
    });

    it("finds the cutoff with the most right pairs in one pass, as a full count of every cut point does", () => {
        const byCount = (pairs: Array<{ score: number; same: boolean }>) => {
            const values = [...new Set(pairs.map((pair) => pair.score))].sort((a, b) => a - b);
            const between = values.slice(1).map((value, i) => (value + values[i]!) / 2);
            const cuts = [values[0]! - 1e-6, ...between, values.at(-1)! + 1e-6];
            const right = cuts.map((cut) => pairs.filter((pair) => pair.score >= cut === pair.same).length);
            const chosen = cuts.filter((_, i) => right[i] === Math.max(...right));
            return chosen[Math.floor(chosen.length / 2)]!;
        };
        for (let seed = 1; seed <= 40; seed++) {
            // Few distinct scores, so most of them are ties.
            const pairs = Array.from({ length: 30 }, (_, i) => ({
                score: ((i * 7 * seed) % 11) / 10,
                same: (i * i * seed) % 5 < 2,
            }));
            expect(bestCutoff(pairs)).toBe(byCount(pairs));
        }

        // A meeting of 300 lines. Counting every pair at every cut point is about two billion visits.
        const many = Array.from({ length: 44_850 }, (_, i) => ({ score: i / 44_850, same: i >= 20_000 }));
        expect(bestCutoff(many)).toBeCloseTo(20_000 / 44_850, 4);
    });

    it("compares models on the clips that all of them could embed", () => {
        const vector = (clip: number, person: string, vector: number[]) => ({ clip, line: clip, person, vector });
        // Clip 3 is a hard one: A sounds like B there. The second model gives no vector for it and equals the first else.
        const all = [
            vector(0, "A", [1, 0]),
            vector(1, "A", [0.9, 0.1]),
            vector(2, "B", [0, 1]),
            vector(3, "A", [0.1, 0.9]),
            vector(4, "B", [0.1, 1]),
        ];
        const { clips, aucs } = roundAucs({
            vectors: [all, all.filter(({ clip }) => clip !== 3)],
            rounds: 2,
            keeps: (round, line) => round === 0 || line !== 4,
        });
        expect(clips).toBe(4);
        expect(aucs[0]).toEqual(aucs[1]!);
        expect(aucs[0]).toEqual([1, 1]);
    });

    it("splits the pairs by person and keeps each pair of people apart", () => {
        const items = [
            { person: "A", vector: [1, 0, 0] },
            { person: "A", vector: [0.9, 0.1, 0] },
            { person: "B", vector: [0, 1, 0] },
            { person: "B", vector: [0.1, 0.9, 0] },
            { person: "C", vector: [0, 0, 1] },
        ];
        const scores = pairScores(items);
        const separation = separationOf(items);

        expect(scores.same).toHaveLength(2);
        expect(scores.different).toHaveLength(8);
        expect(separation.vectors).toEqual({ A: 2, B: 2, C: 1 });
        expect(separation.within.C).toBeNull();
        expect(separation.within.A).toBeGreaterThan(0.99);
        expect(Object.keys(separation.between)).toEqual(["A|B", "A|C", "B|C"]);
        expect(separation.pairAuc["A|B"]).toBe(1);
        expect(separation.pairAuc["A|C"]).toBe(1);
        expect(separation.auc).toBe(1);
        expect(separation.samePairs).toBe(2);
        expect(separation.differentPairs).toBe(8);
    });

    it("never pairs two vectors of one truth line, and pairs only the chosen indices", () => {
        const items = [
            { person: "A", line: 1, vector: [1, 0] },
            { person: "A", line: 1, vector: [1, 0.1] },
            { person: "A", line: 2, vector: [0.9, 0.2] },
            { person: "B", line: 3, vector: [0, 1] },
        ];

        expect(pairScores(items).same).toHaveLength(2);
        expect(pairScores(items).different).toHaveLength(3);
        expect(pairScores(items, { indices: [0, 1, 3] })).toEqual({
            same: [],
            different: [expect.any(Number), expect.any(Number)],
        });
        expect(separationOf(items).samePairs).toBe(2);
    });
});

describe("the arms of our own recording", () => {
    const zero = Date.parse("2026-01-01T10:00:00.000Z");
    const readings = (speaking: SpeakingObservation[]) =>
        asCallReadings({ speaking, people: ["Bob Stone"], platform: "teams", clock: new LineClock(zero) }).map(
            (row) => [(row.at - zero) / 1000, row.speaking?.join() ?? null, row.reason]
        );

    it("hold a mark until the next one, with a sign of life each minute, and end it in a long silence", () => {
        expect(
            readings([
                { tSec: 5, speaking: ["Bob Stone"], validUntilSec: 15 },
                { tSec: 135, speaking: [], validUntilSec: 145 },
                { tSec: 900, speaking: ["Bob Stone"], validUntilSec: 910 },
            ])
        ).toEqual([
            [5, "Bob Stone", undefined],
            [65, "Bob Stone", undefined],
            [125, "Bob Stone", undefined],
            [135, "", undefined],
            [145, null, undefined],
            [900, "Bob Stone", undefined],
            [910, null, undefined],
        ]);
    });

    it("keep a failed read as failed, with our word for the reason", () => {
        const failed = { speaking: [], speakingUnknown: true };
        expect(
            readings([
                { ...failed, tSec: 1, reason: "source_occluded", validUntilSec: 3 },
                { ...failed, tSec: 3, reason: "never seen before", validUntilSec: 5 },
            ])
        ).toEqual([
            [1, null, "covered"],
            [3, null, "read-failed"],
            [5, null, undefined],
        ]);
    });

    it("label a line by the side of our speech, and a line without speech by the nearest one", () => {
        const lines = [
            { startSec: 0, speaker: "Bob Stone", text: "Hello." },
            { startSec: 10, speaker: "Bob Stone", text: "Hi." },
            { startSec: 40, speaker: "Bob Stone", text: "Bye." },
        ];
        const segments = [
            { startSec: 0, endSec: 9, channel: "system" as const },
            { startSec: 12, endSec: 20, channel: "mic" as const },
            { startSec: 13, endSec: 14, channel: "system" as const },
        ];
        expect(sidesOf(lines.slice(0, 2), segments)).toEqual(["system", "mic"]);
        expect(sidesOf([{ startSec: 40, speaker: "Bob Stone", text: "Bye." }], segments)).toEqual(["mic"]);
        expect(ownLines(lines, segments).map((line) => line.speaker)).toEqual(["Speaker 2", "Speaker 1", "Speaker 1"]);
    });

    it("leave no person that only the other app saw, and keep what a person or the call report said", () => {
        const record = meetingRecordSchema.parse({
            ...{ id: "m", version: 1, title: "Weekly", start: "2026-01-01T10:00:00.000Z" },
            ...{ createdBy: "new", createdAt: "2026-01-01T10:00:00.000Z", updatedAt: "2026-01-01T10:00:00.000Z" },
            sources: { wisprflow: { meetingId: "w" } },
            participants: [
                { name: "Bob Stone", from: ["platform-roster"] },
                { name: "Cyril Hill", from: ["user", "platform-roster"] },
            ],
            seats: { room: ["Alice Doe"], remote: [] },
            evidence: { indicator: [{ tSec: 1, speaking: ["Bob Stone"] }] },
        });
        const audio = { sourceMeetingId: "m", path: "/x/two.ogg", sha256: "a".repeat(64), bytes: 1, savedAt: "2026" };
        const alone = ownAloneRecord(record, { startedAt: "2026-01-01T10:00:02.000Z", audio });
        expect(SafeJSON.stringify(alone)).not.toContain("Bob Stone");
        expect(alone.participants).toMatchObject([{ name: "Cyril Hill", from: ["user"] }]);
        expect(alone.sources).toEqual({ recorder: { meetingId: "m" } });
        expect(alone.seats).toEqual(record.seats);
        expect(alone.recording?.clock?.startedAt).toBe("2026-01-01T10:00:02.000Z");
    });

    it("score a line by what it shows: several names are not one, and a number is none", () => {
        const line = (shown: string, more: Partial<LineResult> = {}): LineResult => ({
            ...{ line: 0, from: 0, to: 1, name: shown, disposition: "guess", shown },
            ...more,
        });
        const verdict = (shown: LineResult) =>
            verdictOf({
                line: shown,
                person: "Bob Stone",
                isPerson: (name) => name === "Alice Doe",
                same: (a, b) => a === b,
            });
        expect(verdict(line("[Bob Stone: 80 %]"))).toBe("right");
        expect(verdict(line("[Alice Doe: 80 %]"))).toBe("wrong");
        expect(verdict(line("Speaker 2"))).toBe("none");
        expect(verdict(line("Laptop", { disposition: "source" }))).toBe("none");
        expect(verdict(line("[Bob Stone: 80 %]", { segments: ["[Bob Stone: 80 %]", "[Alice Doe: 60 %]"] }))).toBe(
            "several"
        );
    });

    it("count a long voice that shows no name on most of its lines", () => {
        const heard = (line: number, group: string, seconds: number): HeardLine => ({
            ...{ line, side: "call", kind: "single", verified: true, cleanWindow: false },
            pieces: [[0, seconds * 16_000, "clean", group, ""]] as unknown as Piece[],
        });
        const dump: HearingDump = {
            ...{ meeting: "m", sampler: "s", rate: 16_000 },
            lines: [heard(0, "g1", 20), heard(1, "g1", 20), heard(2, "g2", 40), heard(3, "g3", 5)],
        };
        const shown = [null, null, "[Bob Stone: 80 %]", null].map(
            (name, line): LineResult => ({ line, from: 0, to: 1, name, disposition: "guess", shown: name })
        );
        expect(unnamedVoices(dump, shown)).toEqual({ long: 2, unnamed: 1 });
    });

    it("know the lines that our recorder has no sound of", () => {
        const pieces = [
            { path: "/x/1.m4a", zeroSec: 30, durationSec: 30 },
            { path: "/x/2.m4a", zeroSec: 90, durationSec: 30 },
        ];
        const starts = new Map([
            [0, 5],
            [1, 30],
            [2, 60],
            [3, 100],
        ]);
        expect([...withoutSound(starts, pieces)]).toEqual([0, 2]);
    });

    it("change the default order only for 2 % of the lines", () => {
        const today = { judged: 200, right: 150, wrong: 10 };
        expect(orderSentence(today, { ...today, right: 153 })).toContain("under 2 %");
        expect(orderSentence(today, { ...today, right: 156 })).toContain("should come first");
        expect(orderSentence(today, { ...today, right: 156, wrong: 20 })).toContain("keep the other app first");
    });
});
