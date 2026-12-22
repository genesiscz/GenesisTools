import { averageLinkage, kMeans } from "@genesiscz/utils/numeric/clustering";
import { symmetricEigen } from "@genesiscz/utils/numeric/symmetric-eigen";
import type { VoiceBounds, VoiceLinker } from "./VoiceLinker";

export interface GlobalRule {
    /** Spectral: the share of each row of the cosine matrix that stays, and the least number of entries. */
    readonly keepShare: number;
    readonly minKeep: number;
    /** The most voices the eigengap may answer. */
    readonly maxVoices: number;
    /** Under this many vectors the spectral rule gives way to average linkage cut at `fewCosine`. */
    readonly spectralFloor: number;
    readonly fewCosine: number;
    /** A cluster of this many vectors or fewer joins the nearest larger one. */
    readonly minCluster: number;
    /** Two clusters whose centres are at least this similar are one voice. */
    readonly mergeCosine: number;
    /** A vector with less speech than this is placed by the second pass and never shapes a cluster. */
    readonly trainSamples: number;
    /** At most this many vectors shape the clusters, the ones with the most speech. It bounds the eigen step. */
    readonly maxTrain: number;
    /** Two local voices of one window never share a final voice. */
    readonly constrained: boolean;
    /**
     * A local group whose rivals hold every voice gets a voice of its own when it is less similar to each of them than
     * this. From this cosine on the segmentation may have cut one person in two, so the group shares the nearest voice.
     */
    readonly newVoiceCosine: number;
}

// Cosine values of the 3D-Speaker recipe for this embedding model. None is a probability of identity. The recipe kept
// 1.2 % of each row; 6 % is the middle of the AMI development plateau of right voice counts (ADR 0080), and a
// sparser graph split one person heard in two conditions into two voices.
export const globalRule: GlobalRule = Object.freeze({
    keepShare: 0.06,
    minKeep: 6,
    maxVoices: 15,
    spectralFloor: 40,
    fewCosine: 0.4,
    minCluster: 4,
    mergeCosine: 0.8,
    trainSamples: 1.2 * 16000,
    maxTrain: 800,
    constrained: true,
    newVoiceCosine: 0.4,
});

/** The global route names the voices of each window anew and embeds short speech too: the second pass places it. */
export const globalLocalVoices = Object.freeze({ minVoice: 0.4 * 16000 });

interface Observation {
    readonly group: string;
    readonly vector: Float64Array;
    readonly samples: number;
    readonly window: number;
}

function cosine(a: Float64Array, b: Float64Array): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
        sum += a[i]! * b[i]!;
    }

    return sum;
}

function normalise(vector: Float64Array): Float64Array | undefined {
    const length = Math.sqrt(cosine(vector, vector));
    if (!(length > 0) || !Number.isFinite(length)) {
        return undefined;
    }

    return vector.map((value) => value / length);
}

function cosineMatrix(vectors: readonly Float64Array[]): Float64Array {
    const n = vectors.length;
    const matrix = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
        matrix[i * n + i] = 1;
        for (let j = i + 1; j < n; j++) {
            const value = cosine(vectors[i]!, vectors[j]!);
            matrix[i * n + j] = value;
            matrix[j * n + i] = value;
        }
    }

    return matrix;
}

/** Labels from 0 without gaps, in order of first use. */
function compact(labels: Int32Array): { labels: Int32Array; clusters: number } {
    const ids = new Map<number, number>();
    const compacted = labels.map((label) => {
        if (!ids.has(label)) {
            ids.set(label, ids.size);
        }

        return ids.get(label)!;
    });
    return { labels: compacted, clusters: ids.size };
}

function centres(vectors: readonly Float64Array[], labels: Int32Array, clusters: number): Float64Array[] {
    const sums = Array.from({ length: clusters }, () => new Float64Array(vectors[0]?.length ?? 0));
    for (const [i, vector] of vectors.entries()) {
        const sum = sums[labels[i]!]!;
        for (let d = 0; d < sum.length; d++) {
            sum[d]! += vector[d]!;
        }
    }

    return sums.map((sum) => normalise(sum) ?? sum);
}

/** The eigengap of the pruned cosine graph answers how many voices there are; k-means on its eigenvectors groups. */
function spectral(similarity: Float64Array, n: number, rule: GlobalRule): Int32Array {
    const pruned = new Float64Array(n * n);
    const drop = Math.max(0, Math.min(Math.floor((1 - rule.keepShare) * n), n - rule.minKeep));
    const row = new Float64Array(n);
    for (let i = 0; i < n; i++) {
        row.set(similarity.subarray(i * n, (i + 1) * n));
        row.sort();
        const floor = drop > 0 ? row[drop - 1]! : Number.NEGATIVE_INFINITY;
        for (let j = 0; j < n; j++) {
            const value = similarity[i * n + j]!;
            if (value > floor) {
                pruned[i * n + j] = value;
            }
        }
    }

    const laplacian = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
        let degree = 0;
        for (let j = 0; j < n; j++) {
            if (i !== j) {
                const value = 0.5 * (pruned[i * n + j]! + pruned[j * n + i]!);
                laplacian[i * n + j] = -value;
                degree += value;
            }
        }

        laplacian[i * n + i] = degree;
    }

    const { values, vectors } = symmetricEigen(laplacian, n);
    const limit = Math.min(rule.maxVoices, n - 1);
    let voices = 1;
    let widest = Number.NEGATIVE_INFINITY;
    for (let k = 1; k <= limit; k++) {
        const gap = values[k]! - values[k - 1]!;
        if (gap > widest) {
            widest = gap;
            voices = k;
        }
    }

    const points = new Float64Array(n * voices);
    for (let i = 0; i < n; i++) {
        for (let k = 0; k < voices; k++) {
            points[i * voices + k] = vectors[i * n + k]!;
        }
    }

    return kMeans({ points, count: n, dimension: voices, clusters: voices }).labels;
}

function linked(similarity: Float64Array, n: number, cut: number): Int32Array {
    return averageLinkage({
        distances: similarity.map((cos) => 1 - cos),
        count: n,
        stop: (height) => height > 1 - cut,
    });
}

/**
 * Groups all voice vectors of one channel of one recording at once.
 * Pass 1 clusters the vectors. Pass 2 gives every local group, with or without a vector, to one final voice.
 * An anonymous final voice has no authority to name anyone.
 */
export class GlobalVoices implements VoiceLinker {
    private readonly observations: Observation[] = [];
    private readonly windows: string[][] = [];
    private dimension?: number;
    private finished = false;

    constructor(
        private readonly bounds: VoiceBounds = {},
        private readonly rule: GlobalRule = globalRule
    ) {
        const most = bounds.maxVoices;
        if (most !== undefined && (!Number.isSafeInteger(most) || most < 1)) {
            throw new RangeError("Invalid voice bound");
        }
    }

    separate(groups: readonly string[]) {
        if (this.finished) {
            throw new Error("Recording already assigned");
        }

        this.windows.push([...new Set(groups)]);
    }

    add(group: string, embedding: readonly number[], samples: number) {
        if (
            this.finished ||
            !group ||
            !Number.isSafeInteger(samples) ||
            samples <= 0 ||
            embedding.length > 4096 ||
            (this.dimension !== undefined && embedding.length !== this.dimension)
        ) {
            throw new Error("Invalid voice observation");
        }

        const vector = normalise(Float64Array.from(embedding));
        if (!vector) {
            throw new Error("Invalid voice vector");
        }

        this.dimension = vector.length;
        this.observations.push({ group, vector, samples, window: this.windows.length });
    }

    assign() {
        if (this.finished) {
            throw new Error("Recording already assigned");
        }

        this.finished = true;
        const { rule } = this;
        const most = Math.min(rule.maxVoices, this.bounds.maxVoices ?? rule.maxVoices);
        // A channel with short speech only still gets grouped, by the vectors it has.
        const long = this.observations.filter((row) => row.samples >= rule.trainSamples);
        const train = (long.length ? long : [...this.observations])
            .sort((a, b) => b.samples - a.samples)
            .slice(0, rule.maxTrain);
        const aliases = new Map<string, string>();
        if (!train.length) {
            // No burst was long enough for a vector, so nothing tells two voices apart: the channel is one voice,
            // never one voice per window.
            const [first, ...rest] = new Set(this.windows.flat());
            for (const group of rest) {
                aliases.set(group, first!);
            }

            this.windows.length = 0;
            return aliases;
        }

        const vectors = train.map((row) => row.vector);
        const n = vectors.length;
        const similarity = cosineMatrix(vectors);
        let grouped: Int32Array;
        if (most === 1 || n === 1) {
            grouped = new Int32Array(n);
        } else if (n < rule.spectralFloor) {
            grouped = linked(similarity, n, rule.fewCosine);
        } else {
            grouped = spectral(similarity, n, rule);
        }

        const final = this.place(this.tidy(vectors, grouped, most), most);
        // A final voice carries the id of its member with the most speech.
        const speech = new Map<string, number>();
        for (const row of this.observations) {
            speech.set(row.group, (speech.get(row.group) ?? 0) + row.samples);
        }

        const lead = new Map<number, string>();
        for (const [group, voice] of final) {
            const current = lead.get(voice);
            if (current === undefined || (speech.get(group) ?? 0) > (speech.get(current) ?? 0)) {
                lead.set(voice, group);
            }
        }

        for (const [group, voice] of final) {
            const id = lead.get(voice)!;
            if (id !== group) {
                aliases.set(group, id);
            }
        }

        this.observations.length = 0;
        this.windows.length = 0;
        return aliases;
    }

    /** Small clusters join the nearest large one, near-equal centres merge, and the bound closes the rest. */
    private tidy(vectors: readonly Float64Array[], grouped: Int32Array, most: number): Float64Array[] {
        let { labels, clusters } = compact(grouped);
        const sizes = () => {
            const counts = new Int32Array(clusters);
            for (const label of labels) {
                counts[label]!++;
            }

            return counts;
        };
        const counts = sizes();
        const large = [...counts.keys()].filter((c) => counts[c]! > this.rule.minCluster);
        if (large.length && large.length < clusters) {
            const middle = centres(vectors, labels, clusters);
            const home = [...counts.keys()].map((c) =>
                counts[c]! > this.rule.minCluster
                    ? c
                    : large.reduce((best, other) =>
                          cosine(middle[c]!, middle[other]!) > cosine(middle[c]!, middle[best]!) ? other : best
                      )
            );
            ({ labels, clusters } = compact(labels.map((label) => home[label]!)));
        }

        while (clusters > 1) {
            const middle = centres(vectors, labels, clusters);
            let a = 0;
            let b = 1;
            let best = Number.NEGATIVE_INFINITY;
            for (let i = 0; i < clusters; i++) {
                for (let j = i + 1; j < clusters; j++) {
                    const value = cosine(middle[i]!, middle[j]!);
                    if (value > best) {
                        best = value;
                        a = i;
                        b = j;
                    }
                }
            }

            if (best < this.rule.mergeCosine && clusters <= most) {
                break;
            }

            ({ labels, clusters } = compact(labels.map((label) => (label === b ? a : label))));
        }

        return centres(vectors, labels, clusters);
    }

    /**
     * Every local group gets one final voice: by its vectors when it has any, else by the nearest window. Short speech
     * trains no centre, so a voice that only ever spoke briefly is found here, up to `most` voices.
     */
    private place(trained: readonly Float64Array[], most: number): Map<string, number> {
        const voices = [...trained];
        const rivals = new Map<string, Set<string>>();
        const seen = new Map<string, number[]>();
        for (const [index, groups] of this.windows.entries()) {
            for (const group of groups) {
                seen.set(group, [...(seen.get(group) ?? []), index]);
                const peers = rivals.get(group) ?? new Set<string>();
                for (const other of groups) {
                    if (other !== group) {
                        peers.add(other);
                    }
                }

                rivals.set(group, peers);
            }
        }

        const embedded = new Map<string, { sum: Float64Array; samples: number }>();
        for (const row of this.observations) {
            const entry = embedded.get(row.group) ?? { sum: new Float64Array(row.vector.length), samples: 0 };
            for (let d = 0; d < entry.sum.length; d++) {
                entry.sum[d]! += row.samples * row.vector[d]!;
            }

            entry.samples += row.samples;
            embedded.set(row.group, entry);
            if (!seen.has(row.group)) {
                seen.set(row.group, [row.window]);
            }
        }

        const final = new Map<string, number>();
        const taken = (group: string) => {
            const used = new Set<number>();
            if (this.rule.constrained) {
                for (const peer of rivals.get(group) ?? []) {
                    const voice = final.get(peer);
                    if (voice !== undefined) {
                        used.add(voice);
                    }
                }
            }

            return used;
        };
        for (const [group, { sum }] of [...embedded].sort((a, b) => b[1].samples - a[1].samples)) {
            const held = taken(group);
            const vector = normalise(sum) ?? sum;
            const score = voices.map((centre) => cosine(vector, centre));
            if (
                held.size === voices.length &&
                voices.length < most &&
                score.every((value) => value < this.rule.newVoiceCosine)
            ) {
                final.set(group, voices.length);
                voices.push(vector);
                continue;
            }

            // When its rivals hold every voice, the bound wins and the group shares the best one.
            const used = held.size < voices.length ? held : new Set<number>();
            let best = -1;
            for (const voice of voices.keys()) {
                if (!used.has(voice) && (best < 0 || score[voice]! > score[best]!)) {
                    best = voice;
                }
            }

            final.set(group, best);
        }

        // A group without a vector goes to the voice heard nearest in time that no rival of it holds. It never makes a
        // voice: nothing says that it sounds different, and a channel would get one voice for every cough.
        const heard: Array<Set<number>> = this.windows.map(() => new Set<number>());
        for (const [group, voice] of final) {
            for (const index of seen.get(group) ?? []) {
                heard[index]?.add(voice);
            }
        }

        for (const [group, indexes] of seen) {
            if (final.has(group)) {
                continue;
            }

            const held = taken(group);
            const used = held.size < voices.length ? held : new Set<number>();
            let choice = -1;
            for (let reach = 0; reach < this.windows.length && choice < 0; reach++) {
                for (const index of [indexes[0]! - reach, indexes.at(-1)! + reach]) {
                    for (const voice of heard[index] ?? []) {
                        if (!used.has(voice) && choice < 0) {
                            choice = voice;
                        }
                    }
                }
            }

            if (choice >= 0) {
                final.set(group, choice);
            }
        }

        return final;
    }
}
