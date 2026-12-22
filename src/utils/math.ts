/**
 * Shared math utilities.
 */

/**
 * Largest value in an iterable, without `Math.max(...iterable)`.
 *
 * The spread passes one ARGUMENT per element, and every engine caps the argument count, so
 * the idiomatic one-liner throws `RangeError: Maximum call stack size exceeded` on a large
 * collection. Real trigger: a Spotify library of 29,498 distinct songs is already within
 * the same order of magnitude as V8's limit.
 *
 * `floor` is returned when the iterable is empty, and doubles as the "at least this" guard
 * that callers were expressing with `Math.max(..., 1)`.
 */
export function maxOf(values: Iterable<number>, floor = Number.NEGATIVE_INFINITY): number {
    let max = floor;
    for (const v of values) {
        if (v > max) {
            max = v;
        }
    }

    return max;
}

/**
 * The `p`-th percentile (0..1) with linear interpolation between ranks; undefined for no values. An exact rank returns
 * its value as it is (`Infinity` too); between two ranks a non-finite neighbour gives what IEEE arithmetic gives.
 */
export function percentile(values: readonly number[], p: number): number | undefined {
    if (values.length === 0) {
        return undefined;
    }

    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.min(Math.max(p, 0), 1) * (sorted.length - 1);
    const low = Math.floor(rank);
    const high = Math.ceil(rank);

    if (low === high) {
        return sorted[low];
    }

    return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
}

/**
 * Compute cosine distance between two vectors.
 * Returns 0 for identical vectors, 2 for opposite vectors.
 */
export function cosineDistance(a: Float32Array, b: Float32Array): number {
    if (a.length !== b.length) {
        throw new RangeError(`Vector lengths must match (got ${a.length} and ${b.length})`);
    }

    let dot = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }

    const denom = Math.sqrt(normA) * Math.sqrt(normB);

    if (denom === 0) {
        return 2;
    }

    return 1 - dot / denom;
}

/** The middle value (the mean of the two middle ones for an even count); undefined for none. */
export function median(values: number[]): number | undefined {
    if (values.length === 0) {
        return undefined;
    }

    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export interface SampleSummary {
    n: number;
    median: number;
    p90: number;
    min: number;
    max: number;
}

/** Count, median, 90th percentile and range of a sample; undefined for none, so "no data" never reads as 0. */
export function summarizeSample(values: readonly number[]): SampleSummary | undefined {
    const middle = percentile(values, 0.5);
    const p90 = percentile(values, 0.9);
    if (middle === undefined || p90 === undefined) {
        return undefined;
    }

    return { n: values.length, median: middle, p90, min: -maxOf(values.map((v) => -v)), max: maxOf(values) };
}
