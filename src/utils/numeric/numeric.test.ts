import { describe, expect, test } from "bun:test";
import { averageLinkage, kMeans } from "./clustering";
import { symmetricEigen } from "./symmetric-eigen";

describe("symmetricEigen", () => {
    test("returns ascending eigenvalues and unit eigenvectors of a known matrix", () => {
        const { values, vectors } = symmetricEigen([2, 1, 0, 1, 2, 1, 0, 1, 2], 3);
        expect([...values].map((value) => Number(value.toFixed(9)))).toEqual(
            [2 - Math.SQRT2, 2, 2 + Math.SQRT2].map((value) => Number(value.toFixed(9)))
        );
        const middle = [vectors[1], vectors[4], vectors[7]].map((value) => Math.abs(value!));
        expect(middle[0]).toBeCloseTo(Math.SQRT1_2, 9);
        expect(middle[1]).toBeCloseTo(0, 9);
        expect(middle[2]).toBeCloseTo(Math.SQRT1_2, 9);
    });

    test("satisfies A v = lambda v on a matrix with repeated and zero eigenvalues", () => {
        // The Laplacian of two triangles and one lone point: three components, so three zero eigenvalues.
        const n = 7;
        const a = new Float64Array(n * n);
        for (const [i, j] of [
            [0, 1],
            [1, 2],
            [0, 2],
            [3, 4],
            [4, 5],
            [3, 5],
        ] as const) {
            a[i * n + j] = -1;
            a[j * n + i] = -1;
            a[i * n + i]! += 1;
            a[j * n + j]! += 1;
        }
        const { values, vectors } = symmetricEigen(a, n);
        expect([...values].map((value) => Math.abs(Math.round(value * 1e9) / 1e9))).toEqual([0, 0, 0, 3, 3, 3, 3]);
        for (let j = 0; j < n; j++) {
            let norm = 0;
            for (let i = 0; i < n; i++) {
                let product = 0;
                for (let k = 0; k < n; k++) {
                    product += a[i * n + k]! * vectors[k * n + j]!;
                }
                expect(product).toBeCloseTo(values[j]! * vectors[i * n + j]!, 9);
                norm += vectors[i * n + j]! ** 2;
            }
            expect(norm).toBeCloseTo(1, 9);
        }
        expect(symmetricEigen([], 0).values).toHaveLength(0);
        expect(() => symmetricEigen([1, 2, 3], 2)).toThrow(RangeError);
    });
});

describe("kMeans and averageLinkage", () => {
    const points = Float64Array.from([0, 0, 0.1, 0, 0, 0.1, 5, 5, 5.1, 5, 5, 5.1, 9, 0]);

    test("k-means separates clear groups and repeats its answer", () => {
        const { labels, inertia } = kMeans({ points, count: 7, dimension: 2, clusters: 3 });
        expect(new Set(labels.subarray(0, 3)).size).toBe(1);
        expect(new Set(labels.subarray(3, 6)).size).toBe(1);
        expect(new Set(labels).size).toBe(3);
        expect(inertia).toBeLessThan(0.1);
        expect([...kMeans({ points, count: 7, dimension: 2, clusters: 3 }).labels]).toEqual([...labels]);
        expect(new Set(kMeans({ points, count: 7, dimension: 2, clusters: 20 }).labels).size).toBe(7);
        expect(() => kMeans({ points, count: 0, dimension: 2, clusters: 1 })).toThrow(RangeError);
    });

    test("average linkage joins the nearest clusters until the stop rule holds", () => {
        const count = 7;
        const distances = new Float64Array(count * count);
        for (let i = 0; i < count; i++) {
            for (let j = 0; j < count; j++) {
                distances[i * count + j] = Math.hypot(
                    points[2 * i]! - points[2 * j]!,
                    points[2 * i + 1]! - points[2 * j + 1]!
                );
            }
        }
        const near = averageLinkage({ distances, count, stop: (height) => height > 1 });
        expect([...near]).toEqual([0, 0, 0, 1, 1, 1, 2]);
        const two = averageLinkage({ distances, count, stop: (_height, clusters) => clusters <= 2 });
        expect(new Set(two).size).toBe(2);
        expect(two[6]).toBe(two[3]!);
        expect(new Set(averageLinkage({ distances, count, stop: () => false })).size).toBe(1);
        expect(() => averageLinkage({ distances: [0, 1], count: 2, stop: () => true })).toThrow(RangeError);
    });
});
