/** A small repeatable generator (mulberry32), so a clustering gives the same answer on every run. */
function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

export interface KMeansInput {
    /** Row-major, `count` rows of `dimension` values. */
    readonly points: Float64Array;
    readonly count: number;
    readonly dimension: number;
    readonly clusters: number;
    /** Independent starts; the one with the least inertia wins. */
    readonly restarts?: number;
    readonly iterations?: number;
    readonly seed?: number;
}

export interface KMeansResult {
    readonly labels: Int32Array;
    /** Sum of squared distances of the points to their centres. */
    readonly inertia: number;
}

/** Lloyd's k-means with k-means++ starts. Repeatable: the same input gives the same labels. */
export function kMeans(input: KMeansInput): KMeansResult {
    const { points, count, dimension, restarts = 10, iterations = 100 } = input;
    for (const [name, value] of Object.entries({ count, dimension, clusters: input.clusters, restarts, iterations })) {
        if (!Number.isSafeInteger(value) || value < 1) {
            throw new RangeError(`k-means needs a whole number of at least 1 for ${name}, got ${value}`);
        }
    }

    if (points.length !== count * dimension) {
        throw new RangeError("k-means needs count * dimension values");
    }

    const clusters = Math.min(input.clusters, count);

    const random = seeded(input.seed ?? 1);
    const distance = (point: number, centres: Float64Array, centre: number) => {
        let sum = 0;
        for (let d = 0; d < dimension; d++) {
            const delta = points[point * dimension + d]! - centres[centre * dimension + d]!;
            sum += delta * delta;
        }

        return sum;
    };
    let best: KMeansResult | undefined;
    for (let attempt = 0; attempt < restarts; attempt++) {
        const centres = new Float64Array(clusters * dimension);
        const nearest = new Float64Array(count).fill(Number.POSITIVE_INFINITY);
        let chosen = Math.floor(random() * count);
        for (let c = 0; c < clusters; c++) {
            centres.set(points.subarray(chosen * dimension, (chosen + 1) * dimension), c * dimension);
            let total = 0;
            for (let p = 0; p < count; p++) {
                nearest[p] = Math.min(nearest[p]!, distance(p, centres, c));
                total += nearest[p]!;
            }

            let target = random() * total;
            chosen = count - 1;
            for (let p = 0; p < count; p++) {
                target -= nearest[p]!;
                if (target <= 0) {
                    chosen = p;
                    break;
                }
            }
        }

        const labels = new Int32Array(count).fill(-1);
        for (let round = 0; round < iterations; round++) {
            let moved = false;
            for (let p = 0; p < count; p++) {
                let label = 0;
                let least = Number.POSITIVE_INFINITY;
                for (let c = 0; c < clusters; c++) {
                    const d = distance(p, centres, c);
                    if (d < least) {
                        least = d;
                        label = c;
                    }
                }

                if (labels[p] !== label) {
                    labels[p] = label;
                    moved = true;
                }
            }

            if (!moved) {
                break;
            }

            const sizes = new Int32Array(clusters);
            const sums = new Float64Array(clusters * dimension);
            for (let p = 0; p < count; p++) {
                const label = labels[p]!;
                sizes[label]!++;
                for (let d = 0; d < dimension; d++) {
                    sums[label * dimension + d]! += points[p * dimension + d]!;
                }
            }

            for (let c = 0; c < clusters; c++) {
                // An empty cluster keeps its centre.
                if (sizes[c]) {
                    for (let d = 0; d < dimension; d++) {
                        centres[c * dimension + d] = sums[c * dimension + d]! / sizes[c]!;
                    }
                }
            }
        }

        // Measured on the final centres: the last round may have moved them after it gave the labels.
        let inertia = 0;
        for (let p = 0; p < count; p++) {
            inertia += distance(p, centres, labels[p]!);
        }

        if (!best || inertia < best.inertia) {
            best = { labels, inertia };
        }
    }

    return best!;
}

export interface AverageLinkageInput {
    /** Row-major, symmetric, `count` by `count`. */
    readonly distances: ArrayLike<number>;
    readonly count: number;
    /** Asked before each merge with its height and the number of clusters that exist now. True ends the merging. */
    readonly stop: (height: number, clusters: number) => boolean;
}

/**
 * Bottom-up clustering on a distance matrix: join the two clusters with the least mean distance between their
 * points until `stop` says so. Returns a label from 0 for each point. Memory grows with the square of `count`;
 * time is near the square for well-separated data.
 */
export function averageLinkage({ distances, count, stop }: AverageLinkageInput): Int32Array {
    if (!Number.isSafeInteger(count) || count < 0 || distances.length !== count * count) {
        throw new RangeError("A distance matrix needs count * count entries");
    }

    const d = Float64Array.from(distances);
    const size = new Int32Array(count).fill(1);
    const alive = new Uint8Array(count).fill(1);
    const parent = Int32Array.from({ length: count }, (_, i) => i);
    const near = new Int32Array(count).fill(-1);
    const refresh = (row: number) => {
        let best = -1;
        for (let other = 0; other < count; other++) {
            if (other !== row && alive[other] && (best < 0 || d[row * count + other]! < d[row * count + best]!)) {
                best = other;
            }
        }

        near[row] = best;
    };
    for (let row = 0; row < count; row++) {
        refresh(row);
    }

    for (let clusters = count; clusters > 1; clusters--) {
        let a = -1;
        for (let row = 0; row < count; row++) {
            if (alive[row] && near[row]! >= 0 && (a < 0 || d[row * count + near[row]!]! < d[a * count + near[a]!]!)) {
                a = row;
            }
        }

        if (a < 0) {
            break;
        }

        const b = near[a]!;
        const height = d[a * count + b]!;
        if (stop(height, clusters)) {
            break;
        }

        const na = size[a]!;
        const nb = size[b]!;
        for (let other = 0; other < count; other++) {
            if (!alive[other] || other === a || other === b) {
                continue;
            }

            const joined = (na * d[a * count + other]! + nb * d[b * count + other]!) / (na + nb);
            d[a * count + other] = joined;
            d[other * count + a] = joined;
        }

        alive[b] = 0;
        parent[b] = a;
        size[a] = na + nb;
        for (let row = 0; row < count; row++) {
            if (!alive[row]) {
                continue;
            }

            if (row === a || near[row] === a || near[row] === b) {
                refresh(row);
            } else if (d[row * count + a]! < d[row * count + near[row]!]!) {
                near[row] = a;
            }
        }
    }

    const root = (point: number) => {
        let at = point;
        while (parent[at] !== at) {
            at = parent[at]!;
        }

        return at;
    };
    const ids = new Map<number, number>();
    return Int32Array.from({ length: count }, (_, point) => {
        const top = root(point);
        const known = ids.get(top);
        if (known !== undefined) {
            return known;
        }

        ids.set(top, ids.size);
        return ids.size - 1;
    });
}
