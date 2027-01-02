import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { addHistogram, bucketKey, bucketMiddle, type Histogram, histogramPercentile } from "./histogram";
import { buildRawPartSql } from "./sql";

const values = [0, 1, 0.5, 2, 3, 7.5, 1024, -1, -0.25, -900, 0.001, 123456];

describe("metrics histogram", () => {
    test("zero, one and small or negative values each have a key of their own", () => {
        expect(["0", bucketKey(0), bucketKey(1), bucketKey(0.5), bucketKey(-1)]).toEqual(["0", "0", "+0", "+-8", "-0"]);
    });

    test("the largest finite values give a number, not NaN", () => {
        const both: Histogram = { [bucketKey(-Number.MAX_VALUE)]: 1, [bucketKey(Number.MAX_VALUE)]: 1 };

        expect(bucketMiddle(bucketKey(Number.MAX_VALUE))).toBe(Number.MAX_VALUE);
        expect(histogramPercentile(both, 50)).toBe(0);
    });

    test("every value is within 4.5% of the middle of its bucket", () => {
        for (const value of values.filter((each) => each !== 0)) {
            const middle = bucketMiddle(bucketKey(value));
            expect(Math.sign(middle)).toBe(Math.sign(value));
            expect(Math.abs(middle - value) / Math.abs(value)).toBeLessThanOrEqual(0.0451);
        }
    });

    test("SQL builds the same keys", () => {
        const db = new Database(":memory:");
        db.run("CREATE TABLE events (metric_id INTEGER, at INTEGER, value REAL, dims TEXT)");

        for (const value of values) {
            db.run("INSERT INTO events VALUES (1, 0, ?, '{}')", [value]);
        }

        const built = buildRawPartSql(
            1,
            { project: "p", metric: "m" },
            { groups: [], marks: [], kind: "buckets", declared: [] }
        );
        const keys = db
            .query<{ bucket: string }, typeof built.params>(built.sql)
            .all(...built.params)
            .map((row) => row.bucket);
        db.close();
        expect(keys.sort()).toEqual([...new Set(values.map(bucketKey))].sort());
    });

    test("a percentile of merged histograms is within 5% of the values' own", () => {
        const sorted = Array.from({ length: 2_000 }, (_, index) => ((index * 7919) % 2_003) + 1).sort((a, b) => a - b);
        const merged: Histogram = {};

        for (const value of sorted) {
            addHistogram(merged, { [bucketKey(value)]: 1 });
        }

        for (const percent of [50, 90, 99]) {
            const exact = sorted[Math.floor(((sorted.length - 1) * percent) / 100)] ?? 0;
            expect(Math.abs((histogramPercentile(merged, percent) ?? 0) - exact) / exact).toBeLessThan(0.05);
        }

        expect(histogramPercentile({}, 50)).toBeNull();
    });
});
