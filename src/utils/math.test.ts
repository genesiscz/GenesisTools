import { describe, expect, it } from "bun:test";
import { cosineDistance, median, summarizeSample } from "./math";

describe("cosineDistance", () => {
    it("returns 0 for identical vectors", () => {
        const a = new Float32Array([1, 2, 3]);
        const b = new Float32Array([1, 2, 3]);
        expect(cosineDistance(a, b)).toBeCloseTo(0, 5);
    });

    it("returns ~1 for orthogonal vectors", () => {
        const a = new Float32Array([1, 0]);
        const b = new Float32Array([0, 1]);
        expect(cosineDistance(a, b)).toBeCloseTo(1, 5);
    });

    it("returns ~2 for opposite vectors", () => {
        const a = new Float32Array([1, 0]);
        const b = new Float32Array([-1, 0]);
        expect(cosineDistance(a, b)).toBeCloseTo(2, 5);
    });

    it("returns 2 for zero vectors", () => {
        const a = new Float32Array([0, 0, 0]);
        const b = new Float32Array([0, 0, 0]);
        expect(cosineDistance(a, b)).toBe(2);
    });

    it("handles scaled versions of same vector", () => {
        const a = new Float32Array([1, 2, 3]);
        const b = new Float32Array([2, 4, 6]);
        expect(cosineDistance(a, b)).toBeCloseTo(0, 5);
    });
});

describe("median", () => {
    it("takes the middle value of an odd count and the mean of the two middle values of an even count", () => {
        expect(median([9, 1, 5])).toBe(5);
        expect(median([9, 1])).toBe(5);
        expect(median([])).toBeUndefined();
    });
});

describe("summarizeSample", () => {
    it("gives count, median, 90th percentile and range", () => {
        expect(summarizeSample([40, 10, 30, 20, 50])).toEqual({ n: 5, median: 30, p90: 46, min: 10, max: 50 });
        expect(summarizeSample([7])).toEqual({ n: 1, median: 7, p90: 7, min: 7, max: 7 });
    });

    it("has no summary for no values", () => {
        expect(summarizeSample([])).toBeUndefined();
    });
});
