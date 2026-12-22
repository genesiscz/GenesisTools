import { poolVoice } from "../identity/GroupNaming";
import type { PhysicalSpan } from "../signal/VerifiedPcm";
import type { TurnVoice } from "./Diarizer";
import { type FrameScores, frameStates } from "./FrameOverlap";
import { frameGeometry } from "./native-protocol";
import type { VoiceLinker } from "./VoiceLinker";

const rate = 16_000;
export const recordingGrid = Object.freeze({
    width: 10 * rate,
    step: 5 * rate,
    context: 2.5 * rate,
    minRun: 0.2 * rate,
});
const { width, step, context, minRun } = recordingGrid;

/** How one window treats its local voices. Every window names its voices anew, so only the linker joins
 * windows, and each final voice comes back as one set of spans. */
export interface LocalVoices {
    /** The least exclusive speech, in samples, that gets a vector. */
    readonly minVoice: number;
}
const { stride, receptiveField } = frameGeometry;
const voices = [1, 2, 4];
// Pinned three-speaker powerset in increasing cardinality and lexicographic order.
// https://github.com/pyannote/pyannote-audio/blob/develop/src/pyannote/audio/utils/powerset.py
const bits = [0, 1, 2, 4, 3, 5, 6];
interface State {
    fromSample: number;
    toSample: number;
    mask: number;
}

function spans(scores: FrameScores, offset: number, extent: PhysicalSpan) {
    const rows: State[] = [];
    for (const [index, state] of frameStates(scores).entries()) {
        // The frame owns the interval halfway to each neighboring centre.
        const start = offset + index * stride + Math.round((receptiveField - stride) / 2);
        const fromSample = Math.max(start, extent.fromSample),
            toSample = Math.min(start + stride, extent.toSample);
        if (toSample <= fromSample) {
            continue;
        }
        const mask = bits[state]!;
        const last = rows.at(-1);
        if (last?.mask === mask) {
            last.toSample = toSample;
        } else {
            rows.push({ fromSample, toSample, mask });
        }
    }
    return rows;
}

/** One voice, one set of spans: pieces that touch or overlap become one turn. */
function joined<T extends { fromSample: number; toSample: number; group: string }>(turns: readonly T[]): T[] {
    const rows: T[] = [];
    const open = new Map<string, T>();
    for (const turn of [...turns].sort((a, b) => a.fromSample - b.fromSample || a.toSample - b.toSample)) {
        const last = open.get(turn.group);
        if (last && turn.fromSample <= last.toSample) {
            last.toSample = Math.max(last.toSample, turn.toSample);
        } else {
            const row = { ...turn };
            rows.push(row);
            open.set(turn.group, row);
        }
    }
    return rows;
}

function append<T extends { fromSample: number; toSample: number }>(rows: T[], span: T) {
    const last = rows.at(-1);
    if (last && last.toSample === span.fromSample) {
        last.toSample = span.toSample;
    } else {
        rows.push(span);
    }
}

/** Evaluate one fixed grid over one physical recording. Context joins neighboring labels.
 * Only the middle five seconds own samples, so a word heard by two windows votes once.
 * An anonymous group has no authority to name anyone or update the voice library.
 */
export class RecordingTurns {
    constructor(
        private readonly infer: (window: Float32Array) => Promise<FrameScores>,
        private readonly embed: (audio: Float32Array) => readonly number[] | undefined,
        private readonly linker: () => VoiceLinker,
        private readonly local: LocalVoices
    ) {}

    async detect(samples: Float32Array, origin = 0) {
        if (
            !samples.length ||
            !Number.isSafeInteger(origin) ||
            origin < 0 ||
            !samples.every((v) => Number.isFinite(v) && Math.abs(v) <= 1)
        ) {
            throw new Error("Invalid recording samples");
        }
        const identities = this.linker();
        const outputs = new Map<string, Array<{ fromSample: number; toSample: number; group: string }>>();
        const warnings: Array<{ fromSample: number; toSample: number }> = [];
        const heard: Array<{ group: string; vector: readonly number[]; seconds: number }> = [];
        let next = 0,
            encodedSamples = 0,
            calls = 0;
        for (let base = -(origin % step); base < samples.length; base += step) {
            const start = base - context;
            const fromSample = Math.max(0, start),
                toSample = Math.min(start + width, samples.length);
            const window = new Float32Array(width);
            window.set(samples.subarray(fromSample, toSample), fromSample - start);
            const rows = spans(await this.infer(window), start, { fromSample, toSample });
            const names = new Map(voices.map((bit) => [bit, String(next++)]));
            const core = rows.flatMap((row) => {
                const fromSample = Math.max(base, row.fromSample),
                    toSample = Math.min(base + step, row.toSample);
                return fromSample < toSample ? [{ fromSample, toSample, mask: row.mask }] : [];
            });
            for (const { fromSample, toSample, mask } of core) {
                if ((mask & (mask - 1)) !== 0) {
                    append(warnings, { fromSample, toSample });
                }
            }
            const present: string[] = [];
            for (const bit of voices) {
                const group = names.get(bit)!;
                const turns = outputs.get(group) ?? [];
                const active = core.filter((row) => row.mask & bit);
                if (!active.length) {
                    continue;
                }
                present.push(group);
                for (const { fromSample, toSample } of active) {
                    append(turns, { group, fromSample, toSample });
                }
                outputs.set(group, turns);
                const exclusive = active.filter((row) => row.mask === bit && row.toSample - row.fromSample >= minRun);
                const size = exclusive.reduce((n, row) => n + row.toSample - row.fromSample, 0);
                if (size < this.local.minVoice) {
                    continue;
                }
                const audio = new Float32Array(size);
                let cursor = 0;
                for (const { fromSample, toSample } of exclusive) {
                    audio.set(samples.subarray(fromSample, toSample), cursor);
                    cursor += toSample - fromSample;
                }
                calls++;
                encodedSamples += size;
                const vector = this.embed(audio);
                if (vector) {
                    identities.add(group, vector, size);
                    heard.push({ group, vector, seconds: size / rate });
                }
            }
            identities.separate(present);
        }
        const aliases = identities.assign();
        const linked = [...outputs.values()].flat().map((t) => ({ ...t, group: aliases.get(t.group) ?? t.group }));
        const turns = joined(linked).sort((a, b) => a.fromSample - b.fromSample || a.toSample - b.toSample);
        const finals = new Set(turns.map((turn) => turn.group));
        const pooled = [...Map.groupBy(heard, (row) => aliases.get(row.group) ?? row.group)].flatMap(
            ([group, rows]): TurnVoice[] => {
                const voice = finals.has(group) ? poolVoice(rows) : undefined;
                return voice ? [{ group, ...voice }] : [];
            }
        );
        return { turns, warnings, calls, encodedSamples, voices: pooled };
    }
}
