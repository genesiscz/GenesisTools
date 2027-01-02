import { describe, expect, test } from "bun:test";
import type { Reading } from "../reading";
import { rowsOf, worseThan, worstOf } from "./rows";
import { type Known, type Shown, trialsOf } from "./trial";

const reading = (fromSec: number, toSec: number, value: number | null, error = 0.1): Reading => ({
    id: `pause/speaker:A/${fromSec}`,
    detector: { id: "pause", version: 1 },
    quantity: "pause",
    of: "speaker:A",
    when: { fromSec, toSec, peakSec: (fromSec + toSec) / 2 },
    shape: { kind: "event" },
    outcome:
        value === null
            ? { state: "inconclusive", because: "the level was not read" }
            : { state: "measured", value, error: { plus: error, minus: error, parts: [{ from: "edge", share: 1 }] } },
    against: null,
    rule: { say: "a made rule", params: {} },
    basis: { channels: ["sound.level"], count: 1, seen: 1, fps: null, quality: "good", because: [] },
    assumes: [],
    say: "a made pause",
});
const thing = (fromSec: number, value: number): Known => ({ fromSec, toSec: fromSec + value, value });
const shown = (
    person: string,
    known: readonly Known[],
    readings: readonly Reading[],
    more: Partial<Shown> = {}
): Shown => ({
    detector: "pause",
    condition: "as made",
    source: "made",
    person,
    material: `${person}.wav`,
    seconds: 360,
    isKeptBack: false,
    known,
    readings,
    ...more,
});

describe("what is known beside what was told", () => {
    test("each known thing takes the reading that lies on most of it, and the rest are mistakes", () => {
        const trials = trialsOf(
            shown(
                "a",
                [thing(1, 0.5), thing(5, 1), thing(9, 1)],
                [reading(5.1, 6, 0.9), reading(1, 1.5, null), reading(20, 21, 1)]
            )
        );
        expect(trials.map(({ atSec, told, known }) => [atSec, told.answer, known !== null])).toEqual([
            [1, "cannot say", true],
            [5, "value", true],
            [9, "missed", true],
            [20.5, "value", false],
        ]);
    });

    test("a detector that refused the material did not miss a thing, it said that it cannot say", () => {
        const [trial] = trialsOf(shown("a", [thing(1, 0.5)], [], { refused: "the room is too loud" }));
        expect(trial.told).toEqual({ answer: "cannot say", because: "the room is too loud" });
    });
});

describe("the table", () => {
    const people = Array.from({ length: 12 }, (_, i) => `p${i}`);
    /** Told "off" too long, with a stated error of 0.1. */
    const run = (off: (i: number) => number, more: Partial<Shown> = {}): Shown[] =>
        people.map((person, i) =>
            shown(person, [thing(1, 1), thing(4, 1)], [reading(1, 2, 1 + off(i)), reading(4, 5, 1 + off(i))], more)
        );

    test("counts how often the known value lies inside the error that the reading states", () => {
        const [row] = rowsOf(run((i) => (i < 9 ? 0.05 : 0.3)));
        expect(row).toMatchObject({ people: 12, known: 24, told: 24, missed: 0, wrong: 0, hours: 1.2 });
        expect(row.middleMiss).toBeCloseTo(0.05, 9);
        expect(row.inside).toMatchObject({ share: 0.75, of: 24 });
        expect(row.found?.share).toBe(1);
    });

    test("one row for each condition, and the same material gives the same table twice", () => {
        const both = [...run(() => 0), ...run(() => 0.2, { condition: "noise" })];
        expect(rowsOf(both).map(({ condition }) => condition)).toEqual(["as made", "noise"]);
        expect(rowsOf(both)).toEqual(rowsOf(both));
    });

    test("the worst mistakes come first and a value inside its error is none", () => {
        const worst = worstOf(
            run((i) => [0.05, 0.2, 0.9][i] ?? 0),
            3
        );
        expect(worst.map(({ person }) => person)).toEqual(["p2", "p2", "p1"]);
    });

    test("a row is worse only when it falls by more than its range", () => {
        const good = rowsOf(run(() => 0));
        expect(worseThan(rowsOf(run((i) => (i < 1 ? 0.3 : 0))), good)).toEqual([]);
        expect(worseThan(rowsOf(run((i) => (i < 8 ? 0.3 : 0))), good)).toEqual([
            "pause | made | as made: the known value lies inside the stated error in 33%, it was 100%",
        ]);
        expect(worseThan(rowsOf(run(() => 0, { condition: "a new one" })), good)).toEqual([]);
    });

    test("made-up finds count when there are more of them than chance brings", () => {
        const withWrong = (count: number) =>
            people.map((person, i) =>
                shown(person, [thing(1, 1)], [reading(1, 2, 1), ...(i < count ? [reading(30, 31, 1)] : [])])
            );
        expect(worseThan(rowsOf(withWrong(2)), rowsOf(withWrong(1)))).toEqual([]);
        expect(worseThan(rowsOf(withWrong(9)), rowsOf(withWrong(1)))).toEqual([
            "pause | made | as made: 9 wrong finds, there were 1",
        ]);
    });
});

describe("a thing of which only the place is known", () => {
    const place = (fromSec: number, toSec: number): Known => ({ fromSec, toSec, value: null });

    test("may share a find with its neighbour, and may be found twice", () => {
        const together = trialsOf(shown("a", [place(1, 2), place(2.5, 3)], [reading(1, 3, 1)]));
        expect(together.map(({ told }) => told.answer)).toEqual(["value", "value"]);
        const twice = trialsOf(shown("a", [place(1, 5)], [reading(1, 2, 1), reading(4, 5, 1)]));
        expect(twice).toHaveLength(1);
    });

    test("counts neither way where nobody can say", () => {
        const trials = trialsOf(shown("a", [], [reading(1, 2, 1)], { unsure: [{ fromSec: 1.5, toSec: 1.8 }] }));
        expect(trials).toEqual([]);
    });
});

test("nobody reads the mistakes of what is kept back, and its rows count them", () => {
    const kept = shown("a", [thing(1, 1)], [], { isKeptBack: true });
    expect(worstOf([kept], 5)).toEqual([]);
    expect(rowsOf([kept])[0].missed).toBe(1);
});
