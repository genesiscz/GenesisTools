/**
 * A histogram of numbers on a log scale, small enough to stay in a daily total for ever: bucket `floor(log2(v) * 8)`,
 * so a bucket spans a factor of 2^(1/8) and its middle is at most 4.5% off any value in it. Keys are `"0"` for zero,
 * `+<bucket>` for a positive and `-<bucket>` for a negative value (the bucket of its size). The sign is always written:
 * a bare bucket number would make `1` (bucket 0) the same key as zero, and the bucket of `0.5` (-8) a negative value.
 * `sql.ts` builds the same keys in SQL.
 */
export type Histogram = Record<string, number>;

export const BUCKETS_PER_OCTAVE = 8;

export function bucketKey(value: number): string {
    if (value === 0) {
        return "0";
    }

    const bucket = Math.floor(Math.log2(Math.abs(value)) * BUCKETS_PER_OCTAVE);
    return `${value > 0 ? "+" : "-"}${bucket}`;
}

/** The number a bucket answers for: its geometric middle, with the sign of its key. */
export function bucketMiddle(key: string): number {
    if (key === "0") {
        return 0;
    }

    // The middle of the last bucket is past the largest double: two of those with opposite signs would add to NaN.
    const size = Math.min(Number.MAX_VALUE, 2 ** ((Number(key.slice(1)) + 0.5) / BUCKETS_PER_OCTAVE));
    return key.startsWith("-") ? -size : size;
}

/** Adds the counts of `from` into `into`. */
export function addHistogram(into: Histogram, from: Histogram): void {
    for (const [key, count] of Object.entries(from)) {
        into[key] = (into[key] ?? 0) + count;
    }
}

/**
 * The continuous percentile of the values a histogram holds, as SQLite's `percentile()` defines it: position
 * `(n - 1) * percent / 100`, interpolated between its two neighbours, each read as the middle of its bucket. Null for
 * an empty histogram.
 */
export function histogramPercentile(histogram: Histogram, percent: number): number | null {
    const buckets = Object.entries(histogram)
        .filter(([, count]) => count > 0)
        .map(([key, count]) => ({ middle: bucketMiddle(key), count }))
        .sort((a, b) => a.middle - b.middle);
    const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);

    if (total === 0) {
        return null;
    }

    const valueAt = (rank: number): number => {
        let seen = 0;

        for (const bucket of buckets) {
            seen += bucket.count;

            if (rank < seen) {
                return bucket.middle;
            }
        }

        return buckets[buckets.length - 1]?.middle ?? 0;
    };
    const position = ((total - 1) * percent) / 100;
    const low = Math.floor(position);
    const fraction = position - low;
    return fraction === 0 ? valueAt(low) : valueAt(low) * (1 - fraction) + valueAt(low + 1) * fraction;
}
