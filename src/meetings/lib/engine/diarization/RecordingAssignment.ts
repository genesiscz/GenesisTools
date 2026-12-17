import { cosineDistance } from "@genesiscz/utils/math";
import { acousticDigest, type VerifiedPcm } from "../signal/VerifiedPcm";
import { competingSimilarity, exclusiveSpeech, minimumSimilarity, observations } from "./ConstrainedGrouping";
import type { AnonymousTurn } from "./turns";

interface WindowInput {
    pcm: VerifiedPcm;
    turns: readonly AnonymousTurn[];
    support: "eligible" | "mixed" | "unknown";
    maskDigest: string;
    embed: (samples: Float32Array) => readonly number[] | undefined;
}
interface Observation {
    group: string;
    support: string;
    vectors: Float32Array[];
    reason: ReturnType<typeof observations>["reason"] | "excluded";
}
interface Batch {
    from: number;
    to: number;
    turns: readonly AnonymousTurn[];
    voices: Observation[];
}

/** Private, single-recording comparison. Distinct groups within one detection cannot collapse.
 * Every pair in a proposed component must clear the original gate. A weak bridge vetoes the join. */
export class RecordingAssignment {
    readonly #batches: Batch[] = [];
    #source?: string;
    #closed = false;
    constructor(private readonly modelDigest: string) {
        if (!/^[a-f0-9]{64}$/.test(modelDigest)) {
            throw new Error("Missing encoder digest");
        }
    }
    add(input: WindowInput) {
        const { pcm, turns, maskDigest } = input;
        const a = pcm.address;
        const source = acousticDigest([
            a.sourceRevision,
            a.track,
            a.channel,
            a.pieceId,
            a.presentationId,
            a.clockMapId,
        ]);
        if (
            this.#closed ||
            a.sampleRate !== 16000 ||
            (this.#source && this.#source !== source) ||
            !/^[a-f0-9]{64}$/.test(maskDigest) ||
            this.#batches.some((b) => a.fromSample < b.to && b.from < a.toSample)
        ) {
            throw new Error("Incompatible or repeated analysis window");
        }
        const lines = turns.map((t) => ({
            group: t.group,
            fromSample: t.fromSample - a.fromSample,
            toSample: t.toSample - a.fromSample,
        }));
        const request = { samples: pcm.copySamples(), turns: lines, embed: input.embed };
        const groups = exclusiveSpeech(request);
        if (this.#batches.length >= 128 || this.#batches.reduce((n, b) => n + b.voices.length, groups.length) > 256) {
            throw new RangeError("Recording comparison limit");
        }
        const voices = groups.map((v) => ({
            group: v.group,
            support: acousticDigest([a, v.exclusive, this.modelDigest, maskDigest, input.support]),
            ...(input.support === "eligible"
                ? observations(v.exclusive, request)
                : { vectors: [], reason: "excluded" as const }),
        }));
        this.#source = source;
        this.#batches.push({ from: a.fromSample, to: a.toSample, voices, turns: turns.map((t) => ({ ...t })) });
    }
    assign() {
        if (this.#closed) {
            throw new Error("Analysis expired");
        }
        const rows = this.#batches
            .toSorted((a, b) => a.from - b.from)
            .flatMap((batch) => batch.voices.map((voice) => ({ voice, batch })));
        const edges = rows.map(() => new Map<number, number>());
        for (const [i, left] of rows.entries()) {
            for (let j = i + 1; j < rows.length; j++) {
                const right = rows[j]!;
                const a = left.voice.vectors;
                const b = right.voice.vectors;
                if (!a.length || !b.length || a[0]!.length !== b[0]!.length || left.batch === right.batch) {
                    continue;
                }
                let score = 1;
                for (const x of a) {
                    for (const y of b) {
                        score = Math.min(score, 1 - cosineDistance(x, y));
                    }
                }
                if (score >= competingSimilarity) {
                    edges[i]!.set(j, score);
                    edges[j]!.set(i, score);
                }
            }
        }
        const labels = new Map<number, number>();
        const visited = new Set<number>();
        let next = 0;
        let unmatched = 0;
        for (const i of rows.keys()) {
            if (visited.has(i)) {
                continue;
            }
            const component = new Set([i]);
            for (const id of component) {
                visited.add(id);
                for (const peer of edges[id]!.keys()) {
                    component.add(peer);
                }
            }
            const ids = [...component].sort((a, b) => a - b);
            if (
                ids.length > 1 &&
                ids.every((a) => ids.every((b) => a === b || (edges[a]!.get(b) ?? 0) >= minimumSimilarity))
            ) {
                for (const id of ids) {
                    labels.set(id, next);
                }
                next++;
            } else {
                unmatched += ids.length;
                for (const id of ids) {
                    labels.set(id, next++);
                }
            }
        }
        const turns = rows
            .flatMap(({ batch, voice }, i) =>
                batch.turns.filter((t) => t.group === voice.group).map((t) => ({ ...t, group: String(labels.get(i)) }))
            )
            .sort(
                (a, b) => a.fromSample - b.fromSample || a.toSample - b.toSample || Number(a.group) - Number(b.group)
            );
        return {
            turns,
            unmatched,
            groups: next,
            observations: rows.length,
            usable: rows.filter((r) => r.voice.vectors.length).length,
            evidence: Object.fromEntries(
                ["usable", "excluded", "short", "quiet", "unavailable", "invalid", "inconsistent"].map((reason) => [
                    reason,
                    rows.filter((r) => r.voice.reason === reason).length,
                ])
            ),
            sourceDigest: acousticDigest(rows.map((r) => r.voice.support)),
        };
    }
    [Symbol.dispose]() {
        for (const batch of this.#batches) {
            for (const voice of batch.voices) {
                for (const vector of voice.vectors) {
                    vector.fill(0);
                }
            }
        }
        this.#batches.length = 0;
        this.#closed = true;
    }
}
