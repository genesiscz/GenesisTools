import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { meetingItemSchema } from "@genesiscz/utils/meetings/record";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { collectTruth } from "../truth";
import { maxAssignment, scoreDer } from "./der";
import { assembleLedger, conflictTruth, pageRows, truthOf, truthPart } from "./ledger";
import { lineOfClip, saidWithin, scoreLines } from "./lines";
import {
    alignToSource,
    analysisMisses,
    changedLines,
    earGate,
    incomparable,
    invalidity,
    type LineResult,
    personConfirmed,
    rulesKey,
    unguarded,
} from "./rehearsal";
import { bareSource, settleReplayCopy } from "./replay-copy";
import { formatRttm, parseRttm } from "./rttm";
import { aucOf, eerOf, pairScores, separationOf } from "./separation";
import type { DerOptions, LineTruth, PersonTruth, SpeakerTurn } from "./types";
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
        expect(offeredGroup(heard(7, pieces, spoken), part!, 16_000)).toBeUndefined();
        expect(offeredGroup(heard(7, pieces, { ...spoken, cleanWindow: true }), part!, 16_000)).toBe("g1");
        const single = heard(8, [clean(0, 32_000, "g1")], { ...spoken, cleanWindow: true });
        expect(offeredGroup(single, whole!, 16_000)).toBeUndefined();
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
