import { describe, expect, it } from "bun:test";
import { IntervalIndex, moveItem, nextGreater, wrapArray } from "./array";

describe("wrapArray", () => {
    it("wraps a single value in an array", () => {
        expect(wrapArray("hello")).toEqual(["hello"]);
        expect(wrapArray(42)).toEqual([42]);
    });

    it("returns the same array if already an array", () => {
        const arr = [1, 2, 3];
        expect(wrapArray(arr)).toBe(arr);
    });

    it("returns empty array for null", () => {
        expect(wrapArray(null)).toEqual([]);
    });

    it("returns empty array for undefined", () => {
        expect(wrapArray(undefined)).toEqual([]);
    });
});

describe("nextGreater", () => {
    it("answers what a search of the rest of the list answers, also for a list that is not in order", () => {
        const values = [3, 1, null, 4, 4, 2, 9, null, 0, 5, 5, 7, 1];
        const slow = values.map((value, at) =>
            value === null
                ? undefined
                : (values.slice(at + 1).find((other) => other !== null && other > value) ?? undefined)
        );
        expect(nextGreater(values)).toEqual(slow);
    });
});

describe("moveItem", () => {
    it("moves in either direction without mutating a readonly input", () => {
        const input = Object.freeze(["a", "b", "c"]);
        expect(moveItem(input, 0, 2)).toEqual(["b", "c", "a"]);
        expect(moveItem(input, 2, 0)).toEqual(["c", "a", "b"]);
        expect(input).toEqual(["a", "b", "c"]);
    });

    it("returns a copy for empty, unchanged and invalid moves", () => {
        const input = ["a", "b"];
        for (const [from, to] of [
            [0, 0],
            [-1, 0],
            [2, 0],
            [0, 2],
            [NaN, 0],
            [0, Infinity],
            [0.5, 1],
        ]) {
            const moved = moveItem(input, from, to);
            expect(moved).toEqual(input);
            expect(moved).not.toBe(input);
        }
        expect(moveItem([], 0, 0)).toEqual([]);
    });
});

describe("IntervalIndex", () => {
    it("finds the same overlaps as a full scan, with strict ends, in any insertion order", () => {
        const spans: Array<[number, number]> = [];
        let seed = 7;
        const next = () => {
            seed = (seed * 48271) % 2147483647;
            return seed / 2147483647;
        };
        const index = new IntervalIndex<number>();
        for (let i = 0; i < 300; i++) {
            const from = Math.floor(next() * 1000);
            const span: [number, number] = [from, from + 1 + Math.floor(next() * 40)];
            spans.push(span);
            index.add(span[0], span[1], i);
        }
        expect(index.size).toBe(300);
        for (let q = 0; q < 200; q++) {
            const from = Math.floor(next() * 1000);
            const to = from + Math.floor(next() * 30);
            const scan = spans.flatMap(([a, b], i) => (a < to && b > from ? [i] : [])).sort((a, b) => a - b);
            expect(index.overlapping(from, to).sort((a, b) => a - b)).toEqual(scan);
        }
        const edges = new IntervalIndex<string>();
        edges.add(10, 20, "middle");
        expect(edges.overlapping(20, 30)).toEqual([]);
        expect(edges.overlapping(0, 10)).toEqual([]);
        expect(edges.overlapping(19.5, 30)).toEqual(["middle"]);
    });

    it("finds the intervals that hold a point, both ends included", () => {
        const spans = [
            { name: "long", from: 0, to: 100 },
            { name: "early", from: 1, to: 3 },
            { name: "late", from: 50, to: 60 },
            { name: "point", from: 70, to: 70 },
        ];
        const index = new IntervalIndex<string>();
        for (const span of spans.toReversed()) {
            index.add(span.from, span.to, span.name);
        }

        for (const point of [-1, 0, 3, 4, 50, 60, 70, 100, 101]) {
            expect(index.containing(point).toSorted()).toEqual(
                spans
                    .filter((span) => span.from <= point && point <= span.to)
                    .map((span) => span.name)
                    .toSorted()
            );
        }
    });
    it("keeps a fractional interval whose end is the query, though `point - longest` rounds above its start", () => {
        const index = new IntervalIndex<string>();
        index.add(0.3, 1, "fraction");
        expect(1 - 0.7).toBeGreaterThan(0.3);
        expect(index.containing(1)).toEqual(["fraction"]);
        expect(index.containing(0.3)).toEqual(["fraction"]);
        expect(index.overlapping(0.9999999999999999, 2)).toEqual(["fraction"]);

        let seed = 11;
        const next = () => {
            seed = (seed * 48271) % 2147483647;
            return seed / 2147483647;
        };
        const spans: Array<[number, number]> = [];
        const fractions = new IntervalIndex<number>();
        for (let i = 0; i < 300; i++) {
            const from = next() * 100;
            const span: [number, number] = [from, from + next() * 5];
            spans.push(span);
            fractions.add(span[0], span[1], i);
        }
        for (const [i, [from, to]] of spans.entries()) {
            expect(fractions.containing(to)).toContain(i);
            expect(fractions.containing(from)).toContain(i);
        }
    });
});
