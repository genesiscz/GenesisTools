import { addVector, dot, unit } from "../embedding/vectors";
import type { VoiceLinker } from "./VoiceLinker";

// These are cosine gates for anonymous continuity. None is a calibrated probability of identity.
export const recurrence = Object.freeze({ similarity: 0.5, margin: 0.08, minConsistency: 0.35, maxCenters: 64 });

interface Observed {
    readonly group: string;
    readonly vectors: number[][];
    readonly sum: number[];
    samples: number;
}
interface Center {
    readonly id: string;
    readonly members: Set<string>;
    readonly sum: number[];
    vector: number[];
}

/** One physical channel in one recording. Each owned core supplies at most one observation
 * for each local voice. A short, mixed or disputed return keeps its local group.
 */
export class RecurringVoices implements VoiceLinker {
    private readonly observed = new Map<string, Observed>();
    private readonly conflicts = new Map<string, Set<string>>();
    private dimension?: number;
    private finished = false;

    separate(groups: readonly string[]) {
        if (this.finished) {
            throw new Error("Recording already assigned");
        }
        for (const group of groups) {
            const peers = this.conflicts.get(group) ?? new Set<string>();
            for (const other of groups) {
                if (group !== other) {
                    peers.add(other);
                }
            }
            this.conflicts.set(group, peers);
        }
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
            throw new Error("Invalid recurring voice observation");
        }
        const vector = unit([...embedding]);
        if (!vector) {
            throw new Error("Invalid voice vector");
        }
        this.dimension = vector.length;
        const row = this.observed.get(group) ?? {
            group,
            vectors: [],
            sum: Array<number>(vector.length).fill(0),
            samples: 0,
        };
        addVector(row.sum, vector, 1);
        row.vectors.push(vector);
        row.samples += samples;
        this.observed.set(group, row);
    }

    /** Longest independent speech first. Never chain a weak bridge or collapse two local speakers. */
    assign() {
        if (this.finished) {
            throw new Error("Recording already assigned");
        }
        this.finished = true;
        const aliases = new Map<string, string>();
        const centers: Center[] = [];
        const sorted = [...this.observed.values()].sort((a, b) => b.samples - a.samples);
        for (const row of sorted) {
            const vector = unit(row.sum);
            if (!vector || row.vectors.some((v) => dot(v, vector) < recurrence.minConsistency)) {
                continue;
            }
            const ranked = centers
                .map((center) => ({ center, score: dot(center.vector, vector) }))
                .sort((a, b) => b.score - a.score);
            const first = ranked[0];
            if (!first || first.score < recurrence.similarity) {
                if (centers.length < recurrence.maxCenters) {
                    centers.push({ id: row.group, members: new Set([row.group]), sum: [...row.sum], vector });
                }
                continue;
            }
            const { center, score } = first;
            const blocked = this.conflicts.get(row.group);
            if (score - (ranked[1]?.score ?? -1) < recurrence.margin || blocked?.intersection(center.members).size) {
                continue;
            }
            center.members.add(row.group);
            aliases.set(row.group, center.id);
            addVector(center.sum, row.sum, 1);
            center.vector = unit(center.sum)!;
        }
        this.observed.clear();
        this.conflicts.clear();
        return aliases;
    }
}
