import { describe, expect, test } from "bun:test";
import { rankBetween, ranksBetween, ranksFor } from "./rank";

function expectAscending(keys: (string | undefined)[]): void {
    const real = keys.filter((key): key is string => key !== undefined);

    for (let index = 1; index < real.length; index++) {
        expect(real[index - 1] < real[index]).toBe(true);
    }
}

describe("rankBetween", () => {
    test("a key sorts between its two bounds, at the ends too", () => {
        const [first, second] = ranksFor(2);
        expectAscending([rankBetween(undefined, first), first, rankBetween(first, second), second]);
        expectAscending([second, rankBetween(second, undefined)]);
        expect(rankBetween(undefined, undefined)).toBe(first);
        expect(() => rankBetween(second, first)).toThrow();
    });

    test("2,000 inserts at one spot stay in order, from either side, and no key ends in 0", () => {
        const [low, high] = ranksFor(2);
        let up = low;
        let down = high;

        for (let index = 0; index < 2000; index++) {
            const next = rankBetween(up, high);
            expectAscending([up, next, high]);
            up = next;
            const prior = rankBetween(low, down);
            expectAscending([low, prior, down]);
            down = prior;
            // Every key, not only the last one; a key of the fixed head width may end in 0.
            expect([next, prior].filter((key) => key.length > 8 && key.endsWith("0"))).toEqual([]);
        }
    });

    test("the front of the order never runs out", () => {
        let first = "00000003";

        for (let index = 0; index < 200; index++) {
            const next = rankBetween(undefined, first);
            expect(next < first).toBe(true);
            first = next;
        }
    });
});

describe("ranksBetween", () => {
    test("the keys are in order and inside the bounds, for every kind of bound", () => {
        const [low, high] = ranksFor(2);
        const tight = rankBetween(low, rankBetween(low, high));

        for (const [before, after] of [
            [undefined, undefined],
            [low, undefined],
            [undefined, high],
            [undefined, "00000002"],
            [low, high],
            [low, tight],
        ] as const) {
            const keys = ranksBetween(before, after, 300);
            expect(keys).toHaveLength(300);
            expectAscending([before, ...keys, after]);
        }
    });
});
