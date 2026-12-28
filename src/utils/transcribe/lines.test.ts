import { describe, expect, test } from "bun:test";
import { applyCorrections } from "./apply";
import { lineEvidence, spokenSpan, withSpokenParts } from "./evidence";
import { placeBeforeReconnects, placeLines } from "./line-places";
import { heardIn, LINE_AT_TOLERANCE_SEC, TranscriptLines } from "./lines";
import type { TranscriptEntry } from "./types";

function line(speaker: string, startSec: number | undefined, text: string): TranscriptEntry {
    return { speaker, startSec, text };
}

describe("lines that stand early", () => {
    test("a distance that is the recognizer's own delay once rounded moves no line", () => {
        const said = (seed: number) => Array.from({ length: 10 }, (_, word) => `w${seed}x${word}`).join(" ");
        const lines = Array.from({ length: 50 }, (_, at) => line("Alice Example", at * 100, said(at)));
        // 20 lines at home, then lines just past the limit; the one a little further on tells the two apart.
        const live = lines.map(({ startSec, text }, at) => {
            const from = startSec! + (at < 20 ? 59.875 : at === 20 ? 64.9 : 60.125);
            // Ten words at the reader's own pace for a line without an end.
            return { startSec: from, endSec: from + 3.5, channel: "mic" as const, text };
        });

        expect(placeLines(lines, live).shifts).toEqual([]);
    });
});

describe("the segments just before a new connection", () => {
    const said = (seed: number) => Array.from({ length: 6 }, (_, word) => `w${seed}x${word}`).join(" ");
    const segment = (startSec: number, connection: number, text?: string) => ({
        startSec,
        endSec: startSec + 2,
        channel: "mic" as const,
        connection,
        text,
    });
    // Three segments stand 30, 40 and 50 s early.
    const early = [segment(10, 0, said(1)), segment(20, 0, said(2)), segment(30, 0, said(3))];
    const lines = [40, 60, 80].map((startSec, at) => line("Alice Example", startSec, said(at + 1)));
    const startsOf = (segments: ReturnType<typeof segment>[]) =>
        placeBeforeReconnects(segments, segments, lines).segments.map(({ startSec }) => startSec);

    test("the words of one connection move no segment of a later one", () => {
        expect(startsOf([...early, segment(100, 1), segment(200, 2)])).toEqual([40, 60, 80, 100, 200]);
    });

    test("a segment whose words stand nowhere ends before the new connection begins", () => {
        const found = startsOf([...early, segment(90, 0), segment(100, 1)]);

        expect(found).toEqual([40, 60, 80, 98, 100]);
    });

    test("a segment that the energy put after the new connection began ends before it", () => {
        const segments = [...early, segment(90, 0), segment(100, 1)];
        const placed = segments.map((one) => (one.startSec === 90 ? { ...one, startSec: 105, endSec: 107 } : one));

        expect(placeBeforeReconnects(segments, placed, lines).segments.map(({ startSec }) => startSec)).toEqual([
            40, 60, 80, 98, 100,
        ]);
    });
});

describe("heard words", () => {
    test("match whole words only: Ada is not found inside zadání", () => {
        expect(heardIn("Tak to je zadání od Ady.", "Ada")).toEqual([]);
        expect(heardIn("Ada poslala zadání, a pak Ada odešla.", "Ada").map((found) => found.at)).toEqual([0, 26]);
    });

    test("match any case, Czech letters too, and any run of spaces, while diacritics stay as written", () => {
        expect(heardIn("ČEZ a  Účet", "čez")).toEqual([{ at: 0, text: "ČEZ" }]);
        expect(heardIn("ČEZ a  Účet", "a účet")).toEqual([{ at: 4, text: "a  Účet" }]);
        expect(heardIn("Ucet", "účet")).toEqual([]);
    });

    test("the n-th occurrence in a range, and the spot it is said at from its place in the line", () => {
        const lines = new TranscriptLines([
            line("Alice Example", 10, "Ada, zadání a Ada."),
            line("Bob Example", 20, "Ada."),
            line("Alice Example", 30, "Konec."),
        ]);
        const range = { heard: "ada", fromSec: 10, toSec: 20 };

        expect(lines.occurrences(range).map((found) => [found.index, found.at])).toEqual([
            [0, 0],
            [0, 14],
            [1, 0],
        ]);
        const late = lines.heardLine(range, 1)!;

        expect(lines.spotSec(late)).toBeCloseTo(10 + (14 / 18) * 10);
        // A late word is in its clip: the clip follows the spot, not the line's first seconds.
        const clip = lines.clip(late)!;

        expect(clip.fromSec).toBeLessThan(lines.spotSec(late)!);
        expect(clip.toSec).toBeGreaterThan(lines.spotSec(late)!);
        expect(lines.context(late, 80)).toMatchObject({ lead: "Ada, zadání a ", heard: "Ada", rest: "." });
    });
});

describe("the line at a time", () => {
    const entries = [
        line("Alice Example", 10, "První věta"),
        line("Speaker 5", 12, "dot"),
        line("Bob Example", 12, "áhnu to zítra."),
        line("Alice Example", 20, "Konec."),
    ];
    const lines = new TranscriptLines(entries);

    test("two lines in one second are reported, not guessed", () => {
        expect(lines.at(10)).toEqual({ kind: "found", index: 0 });
        expect(lines.at(12)).toEqual({ kind: "ambiguous", indexes: [1, 2] });
        expect(lines.at(15)).toEqual({ kind: "none" });
        expect(lines.at(12, (entry) => entry.text.includes("zítra"))).toEqual({ kind: "found", index: 2 });
    });

    test("an address names its line while that line still starts at its time", () => {
        expect(lines.resolve({ atSec: 12, line: 2 })).toEqual({ kind: "found", index: 2 });
        expect(lines.resolve({ atSec: 12, line: 0 })).toEqual({ kind: "ambiguous", indexes: [1, 2] });
    });

    test("one rule for the end: the next timed line's start, at least one second on; the last line five", () => {
        expect([0, 1, 2, 3].map((index) => lines.end(index))).toEqual([12, 13, 20, 25]);
    });

    test("the lines starting in a range come in transcript order, both ends included, untimed lines never", () => {
        const unordered = new TranscriptLines([
            line("Alice Example", 30, "late"),
            line("Bob Example", undefined, "no time"),
            line("Alice Example", 10, "first"),
            line("Bob Example", 20, "middle"),
            line("Alice Example", 12, "second"),
        ]);
        const between = (fromSec: number, toSec: number) =>
            unordered.startingBetween(fromSec, toSec).map(({ index }) => index);

        expect(between(10, 20)).toEqual([2, 3, 4]);
        expect(between(11, 29.9)).toEqual([3, 4]);
        expect(between(30, 30)).toEqual([0]);
        expect(between(31, 40)).toEqual([]);
    });

    test("a time lookup through the start index finds what a full scan finds, at the tolerance's edges too", () => {
        const entries = [
            line("Alice Example", 30.2, "late"),
            line("Bob Example", undefined, "no time"),
            line("Alice Example", 10.1, "first"),
            line("Bob Example", 10.6, "close"),
            line("Alice Example", 0.3, "early"),
            line("Bob Example", 20, " "),
        ];
        const unordered = new TranscriptLines(entries);
        const scan = (sec: number) =>
            entries.flatMap((entry, index) =>
                entry.startSec !== undefined &&
                Math.abs(entry.startSec - sec) <= LINE_AT_TOLERANCE_SEC &&
                entry.text.trim()
                    ? [index]
                    : []
            );
        for (const sec of [-0.2, 0.8, 9.6, 10.1, 10.35, 11.1, 19.5, 20, 29.7, 30.7, 31]) {
            const found = scan(sec);
            expect(unordered.at(sec)).toEqual(
                found.length === 0
                    ? { kind: "none" }
                    : found.length === 1
                      ? { kind: "found", index: found[0]! }
                      : { kind: "ambiguous", indexes: found }
            );
        }
    });
});

describe("corrections on two lines in one second", () => {
    const entries = [
        line("Alice Example", 10, "Tak to já dot"),
        line("Bob Example", 12, "Jasně."),
        line("Alice Example", 12, "áhnu zítra."),
        line("Bob Example", 20, "Ada a zadání."),
    ];

    test("a join finds the two halves of its word, also with another voice between them in one second", () => {
        const applied = applyCorrections(entries, {
            joins: [{ atSec: 12, joined: "dotáhnu", item: "i1" }],
        });

        expect(applied.entries.map((entry) => entry.text)).toEqual([
            "Tak to já dotáhnu",
            "Jasně.",
            "zítra.",
            "Ada a zadání.",
        ]);
    });

    test("a line fix with two candidate lines does not apply and says so; with an address it applies", () => {
        const twice = [line("A", 5, "To je Ada."), line("B", 5, "Ada ne.")];
        const guessed = applyCorrections(twice, {
            terms: [{ heard: "Ada", replacement: "ADA", atSec: 5, item: "i2" }],
        });

        expect(guessed.entries.map((entry) => entry.text)).toEqual(["To je Ada.", "Ada ne."]);
        expect(guessed.outcomes).toEqual([
            {
                item: "i2",
                status: "ambiguous",
                lines: [
                    { index: 0, startSec: 5 },
                    { index: 1, startSec: 5 },
                ],
                reason: '2 lines start at 00:05 with "Ada"',
            },
        ]);

        const anchored = applyCorrections(twice, {
            terms: [{ heard: "Ada", replacement: "ADA", atSec: 5, line: 1, item: "i2" }],
        });

        expect(anchored.entries.map((entry) => entry.text)).toEqual(["To je Ada.", "ADA ne."]);
        expect(anchored.outcomes[0]).toEqual({ item: "i2", status: "applied", lines: [{ index: 1, startSec: 5 }] });
    });

    test("a term fix never changes the word inside another word", () => {
        const applied = applyCorrections(entries, { terms: [{ heard: "Ada", replacement: "ADA", item: "i3" }] });

        expect(applied.entries[3]!.text).toBe("ADA a zadání.");
    });
});

describe("a line that says where it ends", () => {
    test("the last line of one recording of a joined meeting ends where it ended alone, not at the next recording", () => {
        const entries: TranscriptEntry[] = [
            { speaker: "Alice Example", startSec: 150, text: "First part ends", endSec: 155 },
            { speaker: "Bob Example", startSec: 654.273, text: "Second part starts" },
        ];
        const lines = new TranscriptLines(entries);
        expect(lines.end(0)).toBe(155);
        expect(lines.end(1)).toBe(659.273);
    });
});

describe("a line before a long pause", () => {
    const entries = [
        line("Alice Example", 10, "Ada to pošle."),
        line("Bob Example", 40, "Dobře, díky."),
        line("Alice Example", 42, "Konec."),
    ];
    const segments = [
        { startSec: 9.7, endSec: 10.1 },
        { startSec: 10.4, endSec: 11 },
        { startSec: 11.2, endSec: 12.5 },
        { startSec: 40.3, endSec: 42.1 },
    ];

    test("is spoken where its source heard words, not until the next line starts", () => {
        // The first segment only reaches 0.1 s into the line: it is the end of the line before.
        expect(spokenSpan(segments, { fromSec: 10, toSec: 40 })).toEqual({ fromSec: 10.4, toSec: 12.5 });
        expect(spokenSpan(segments, { fromSec: 40, toSec: 42 })).toEqual({ fromSec: 40.3, toSec: 42 });
        expect(spokenSpan(segments, { fromSec: 42, toSec: 47 })).toBeUndefined();

        const lines = new TranscriptLines(withSpokenParts(entries, segments));
        expect(lines.end(0)).toBe(40);
        expect([0, 1, 2].map((index) => lines.spoken(index))).toEqual([
            { fromSec: 10.4, toSec: 12.5 },
            { fromSec: 40.3, toSec: 42 },
            { fromSec: 42, toSec: 47 },
        ]);
    });

    test("keeps the whole span of a line that was not measured to its end", () => {
        const spoken = (covered: { fromSec: number; toSec: number }[]) =>
            withSpokenParts(entries, segments, covered)[0]?.spoken;

        // Line 0 runs from 10 to 40 s; nothing after 20 s was measured, so it can hold words there.
        expect(spoken([{ fromSec: 0, toSec: 20 }])).toBeUndefined();
        expect(
            spoken([
                { fromSec: 20, toSec: 60 },
                { fromSec: 0, toSec: 20 },
            ])
        ).toEqual({ fromSec: 10.4, toSec: 12.5 });
    });

    test("a word of it is looked for in its words, not in the pause", () => {
        const range = { heard: "pošle", fromSec: 10, toSec: 20 };
        const spot = (of: TranscriptEntry[]) => {
            const lines = new TranscriptLines(of);
            return lines.spotSec(lines.heardLine(range)!)!;
        };

        expect(spot(entries)).toBeGreaterThan(20);
        expect(spot(withSpokenParts(entries, segments))).toBeCloseTo(10.4 + (7 / 13) * 2.1, 5);
    });

    test("is measured for its channel where its words are, and a line without segments over its whole span", () => {
        const asked: Array<[number, number]> = [];
        const share = (from: number, to: number) => {
            asked.push([from, to]);
            return 1;
        };
        const found = lineEvidence(
            entries,
            { segments: segments.map((segment) => ({ ...segment, channel: "mic" as const })), speaking: [] },
            undefined,
            share
        );

        expect(asked).toEqual([
            [10.4, 12.5],
            [40.3, 42],
            [42, 47],
        ]);
        expect(found.map(({ spoken }) => spoken)).toEqual([
            { fromSec: 10.4, toSec: 12.5 },
            { fromSec: 40.3, toSec: 42 },
            undefined,
        ]);
    });
});
