/**
 * How well a speaker-embedding model keeps people apart, from one vector per truth line. No threshold is chosen: the
 * AUC is the share of (same-person pair, different-person pair) comparisons in which the same-person cosine is higher
 * (a tie counts half), and the equal error rate is the point where the share of same-person pairs under a threshold
 * equals the share of different-person pairs at or above it. Pairs are only ever formed inside one meeting.
 */
import { dot, unit } from "../../../../src/meetings/lib/engine/embedding/vectors";

export interface PersonVector {
    readonly person: string;
    /** The truth line the vector was cut from, when several vectors share one line. */
    readonly line?: number;
    /** The clip the vector was cut from, the same number for every model. A line can give several clips. */
    readonly clip?: number;
    readonly vector: readonly number[];
}

/** The cosines of every pair of one meeting, split by whether both vectors belong to one person. */
export interface PairScores {
    readonly same: number[];
    readonly different: number[];
}

export interface Separation {
    /** Vectors per person. */
    readonly vectors: Record<string, number>;
    /** Mean cosine of the pairs inside each person; null with fewer than two vectors. */
    readonly within: Record<string, number | null>;
    /** Mean cosine between two people, keyed `A|B` with A before B. */
    readonly between: Record<string, number>;
    /** AUC of one pair of people: the pairs inside either of them against the pairs between them. */
    readonly pairAuc: Record<string, number | null>;
    readonly samePairs: number;
    readonly differentPairs: number;
    readonly auc: number | null;
    readonly eer: number | null;
}

function mean(values: readonly number[]): number | null {
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

/** P(same-person cosine > different-person cosine), ties counted half, by the rank sum (Mann-Whitney U). */
export function aucOf(same: readonly number[], different: readonly number[]): number | null {
    if (!same.length || !different.length) {
        return null;
    }

    const all = [
        ...same.map((value) => ({ value, same: true })),
        ...different.map((value) => ({ value, same: false })),
    ].sort((a, b) => a.value - b.value);
    let rankSum = 0;
    for (let start = 0; start < all.length; ) {
        let end = start;
        while (end + 1 < all.length && all[end + 1]!.value === all[start]!.value) {
            end++;
        }

        const rank = (start + end) / 2 + 1;
        for (let i = start; i <= end; i++) {
            if (all[i]!.same) {
                rankSum += rank;
            }
        }

        start = end + 1;
    }

    return (rankSum - (same.length * (same.length + 1)) / 2) / (same.length * different.length);
}

/**
 * The equal error rate: over every threshold t at a score, the same-person share under t (missed) and the
 * different-person share at or above t (accepted); at the t where the two are closest, their mean.
 */
export function eerOf(same: readonly number[], different: readonly number[]): number | null {
    if (!same.length || !different.length) {
        return null;
    }

    const sortedSame = [...same].sort((a, b) => a - b);
    const sortedDifferent = [...different].sort((a, b) => a - b);
    const thresholds = [...new Set([...sortedSame, ...sortedDifferent])].sort((a, b) => a - b);
    thresholds.push(Number.POSITIVE_INFINITY);
    let sameUnder = 0;
    let differentUnder = 0;
    let best = { gap: Number.POSITIVE_INFINITY, eer: 1 };
    for (const threshold of thresholds) {
        while (sameUnder < sortedSame.length && sortedSame[sameUnder]! < threshold) {
            sameUnder++;
        }

        while (differentUnder < sortedDifferent.length && sortedDifferent[differentUnder]! < threshold) {
            differentUnder++;
        }

        const missed = sameUnder / sortedSame.length;
        const accepted = (sortedDifferent.length - differentUnder) / sortedDifferent.length;
        const gap = Math.abs(missed - accepted);
        if (gap < best.gap) {
            best = { gap, eer: (missed + accepted) / 2 };
        }
    }

    return best.eer;
}

/**
 * The cutoff with the most right pairs, when a score at or above it says "same person" (the middle one of the best cut
 * points). One pass over the sorted scores: a meeting of 300 lines has about 45,000 pairs and as many cut points.
 */
export function bestCutoff(pairs: ReadonlyArray<{ score: number; same: boolean }>): number {
    const sorted = pairs.toSorted((a, b) => a.score - b.score);
    const values = [...new Set(sorted.map((pair) => pair.score))];
    const cuts = [values[0]! - 1e-6, ...values.slice(1).map((v, i) => (v + values[i]!) / 2), values.at(-1)! + 1e-6];
    let right = sorted.filter((pair) => pair.same).length;
    let under = 0;
    let best = -1;
    let chosen: number[] = [];
    for (const cut of cuts) {
        while (under < sorted.length && sorted[under]!.score < cut) {
            right += sorted[under]!.same ? -1 : 1;
            under++;
        }

        if (right > best) {
            best = right;
            chosen = [cut];
        } else if (right === best) {
            chosen.push(cut);
        }
    }

    return chosen[Math.floor(chosen.length / 2)]!;
}

/** The cosine of every pair of vectors, computed once; `(i, j)` reads it. */
export function cosineTable(items: readonly PersonVector[]): (i: number, j: number) => number {
    const units = items.map((item) => {
        const vector = unit([...item.vector]);
        if (!vector) {
            throw new Error("A speaker vector has no length");
        }

        return vector;
    });
    const n = items.length;
    const table = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
            table[i * n + j] = dot(units[i]!, units[j]!);
        }
    }

    return (i, j) => (i < j ? table[i * n + j]! : table[j * n + i]!);
}

/**
 * Every pair of the vectors at `indices` (all of them when absent) as a cosine, split into same-person and
 * different-person pairs. Two vectors of one truth line never form a pair: their likeness says nothing about the voice.
 */
export function pairScores(
    items: readonly PersonVector[],
    options: { indices?: readonly number[]; cosine?: (i: number, j: number) => number } = {}
): PairScores {
    const indices = options.indices ?? items.map((_, i) => i);
    const cosine = options.cosine ?? cosineTable(items);
    const same: number[] = [];
    const different: number[] = [];
    for (const [n, i] of indices.entries()) {
        for (const j of indices.slice(n + 1)) {
            const a = items[i]!;
            const b = items[j]!;
            if (a.line !== undefined && a.line === b.line) {
                continue;
            }

            (a.person === b.person ? same : different).push(cosine(i, j));
        }
    }

    return { same, different };
}

/**
 * The AUC of every model in each subsample round, on the clips that every model could embed. A model that gives up on a
 * hard clip would else be compared without it, and win for that alone. `keeps` says which lines a round holds.
 */
export function roundAucs(input: {
    /** The vectors of each model, every one with its `clip`. */
    vectors: ReadonlyArray<readonly PersonVector[]>;
    rounds: number;
    keeps: (round: number, line: number) => boolean;
}): { clips: number; aucs: Array<Array<number | null>> } {
    const clips = input.vectors.map((own) => new Set(own.map((vector) => vector.clip)));
    const shared = input.vectors.map((own) => own.filter(({ clip }) => clips.every((held) => held.has(clip))));
    const aucs = shared.map((own) => {
        const cosine = cosineTable(own);
        return Array.from({ length: input.rounds }, (_, round) => {
            const indices = own.flatMap((vector, i) => (input.keeps(round, vector.line ?? i) ? [i] : []));
            const scores = pairScores(own, { indices, cosine });
            return aucOf(scores.same, scores.different);
        });
    });
    return { clips: shared[0]?.length ?? 0, aucs };
}

export function separationOf(items: readonly PersonVector[]): Separation {
    const people = [...new Set(items.map((item) => item.person))].sort();
    const cosine = cosineTable(items);
    const byPair = new Map<string, number[]>();
    const key = (a: string, b: string) => (a <= b ? `${a}|${b}` : `${b}|${a}`);
    for (const [i, a] of items.entries()) {
        for (let j = i + 1; j < items.length; j++) {
            const b = items[j]!;
            if (a.line !== undefined && a.line === b.line) {
                continue;
            }

            const pair = key(a.person, b.person);
            const scores = byPair.get(pair) ?? [];
            scores.push(cosine(i, j));
            byPair.set(pair, scores);
        }
    }

    const within: Record<string, number | null> = {};
    const vectors: Record<string, number> = {};
    for (const person of people) {
        vectors[person] = items.filter((item) => item.person === person).length;
        within[person] = mean(byPair.get(key(person, person)) ?? []);
    }

    const between: Record<string, number> = {};
    const pairAuc: Record<string, number | null> = {};
    for (const [n, a] of people.entries()) {
        for (const b of people.slice(n + 1)) {
            const scores = byPair.get(key(a, b)) ?? [];
            between[key(a, b)] = mean(scores) ?? Number.NaN;
            pairAuc[key(a, b)] = aucOf([...(byPair.get(key(a, a)) ?? []), ...(byPair.get(key(b, b)) ?? [])], scores);
        }
    }

    const same = people.flatMap((person) => byPair.get(key(person, person)) ?? []);
    const different = Object.keys(between).flatMap((pair) => byPair.get(pair) ?? []);
    return {
        vectors,
        within,
        between,
        pairAuc,
        samePairs: same.length,
        differentPairs: different.length,
        auc: aucOf(same, different),
        eer: eerOf(same, different),
    };
}
