import { describe, expect, test } from "bun:test";
import { rangeOfShare, rangeOverGroups, rankingOf, wilson } from "./hits";
import { seededRandom } from "./random";

interface Row {
    person: string;
    right: boolean;
}

const shareOf = (rows: readonly Row[]): number => rows.filter(({ right }) => right).length / rows.length;
const byPerson = { groupOf: ({ person }: Row) => person, measure: shareOf };

/** People with a rate of their own around the same middle, so that the rows of one person are alike. */
function made(
    random: () => number,
    { people, each, middle, apart }: Record<"people" | "each" | "middle" | "apart", number>
): Row[] {
    return Array.from({ length: people }, (_, person) => {
        const own = middle + (random() < 0.5 ? apart : -apart);
        return Array.from({ length: each }, () => ({ person: `p${person}`, right: random() < own }));
    }).flat();
}

describe("rankings", () => {
    test("parted lists give 1, the other way round 0, equal ones a half, and a missing list nothing", () => {
        expect(rankingOf([3, 4], [1, 2])).toBe(1);
        expect(rankingOf([1, 2], [3, 4])).toBe(0);
        expect(rankingOf([5, 5, 5], [5, 5])).toBe(0.5);
        expect(rankingOf([], [1])).toBeNull();
    });

    test("it is the share of pairs in the right order, a tie is half a pair", () => {
        // 2 over 1 and 2 over 2 (half), 4 over both: 3.5 of 4.
        expect(rankingOf([2, 4], [1, 2])).toBe(3.5 / 4);
    });
});

describe("ranges that count people", () => {
    test("a share of 60% over 100 tries reaches from 50% to 69%", () => {
        const { low, high } = wilson(0.6, 100);
        expect(low).toBeCloseTo(0.502, 3);
        expect(high).toBeCloseTo(0.691, 3);
    });

    test("the same rows give the same range, and one group gives none", () => {
        const rows = made(seededRandom(4), { people: 12, each: 6, middle: 0.6, apart: 0.2 });
        expect(rangeOverGroups(rows, byPerson)).toEqual(rangeOverGroups(rows, byPerson));
        expect(rangeOverGroups(rows.slice(0, 6), byPerson)).toBeNull();
    });

    test("holds the true share about 19 times of 20 where a count of rows alone is too sure of itself", () => {
        const random = seededRandom(9);
        const runs = 200;
        let held = 0;
        let heldByRows = 0;

        for (let run = 0; run < runs; run++) {
            const rows = made(random, { people: 20, each: 20, middle: 0.5, apart: 0.35 });
            const share = shareOf(rows);
            const range = rangeOfShare(rows, { ...byPerson, share, draws: 300, seed: run + 1 });
            const alone = wilson(share, rows.length);
            held += range.low <= 0.5 && range.high >= 0.5 ? 1 : 0;
            heldByRows += alone.low <= 0.5 && alone.high >= 0.5 ? 1 : 0;
        }

        expect(held / runs).toBeGreaterThan(0.88);
        expect(heldByRows / runs).toBeLessThan(0.75);
    });

    test("a share of 100% over few rows is not sure", () => {
        const rows = ["a", "b", "c"].map((person) => ({ person, right: true }));
        expect(rangeOfShare(rows, { ...byPerson, share: 1 }).low).toBeLessThan(0.5);
    });
});
