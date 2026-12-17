import type { PhysicalSpan } from "../signal/VerifiedPcm";
import { frameGeometry } from "./native-protocol";

// Contract of the pinned pyannote 3.0 graph at 16 kHz. Frame indices are local to the network window.
const size = 160_000;
const advance = size / 2;
const frames = 589;
const { stride, receptiveField } = frameGeometry;
const classes = 7;

export interface FrameScores {
    readonly dims: readonly number[];
    readonly data: Float32Array;
}

export function frameStates({ dims, data }: FrameScores) {
    if (
        dims.length !== 3 ||
        dims[0] !== 1 ||
        dims[1] !== frames ||
        dims[2] !== classes ||
        !(data instanceof Float32Array) ||
        data.length !== frames * classes
    ) {
        throw new Error("Unexpected overlap tensor");
    }
    const states = new Uint8Array(frames);
    for (let frame = 0; frame < frames; frame++) {
        const start = frame * classes;
        let best = 0;
        let probability = 0;
        for (let state = 0; state < classes; state++) {
            const value = data[start + state]!;
            if (!Number.isFinite(value)) {
                throw new Error("Invalid overlap score");
            }
            probability += Math.exp(value);
            if (value > data[start + best]!) {
                best = state;
            }
        }
        if (Math.abs(1 - probability) > 0.001) {
            throw new Error("Expected normalized log probabilities");
        }

        // State 0 is quiet, 1..3 represent individual local speakers and 4..6 represent pairs.
        // Which two speakers won is meaningless outside this window.
        states[frame] = best;
    }
    return states;
}

function markPairs(scores: FrameScores, offset: number, mask: Uint8Array) {
    for (const [frame, state] of frameStates(scores).entries()) {
        if (state >= 4) {
            const from = offset + frame * stride;
            mask.fill(1, from, from + receptiveField);
        }
    }
}

/** Possible overlap is a veto only. Silence or a negative prediction never certifies a clean voice. */
export class FrameOverlap {
    constructor(private readonly infer: (input: Float32Array) => Promise<FrameScores>) {}

    async detect(samples: Float32Array): Promise<PhysicalSpan[]> {
        if (!samples.length || samples.length > 300 * 16000 || !samples.every((v) => Math.abs(v) <= 1)) {
            throw new Error("Invalid frame input");
        }
        const mask = new Uint8Array(samples.length);
        const last = Math.max(0, samples.length - size);
        for (let offset = 0; ; offset = Math.min(last, offset + advance)) {
            const window = new Float32Array(size);
            window.set(samples.subarray(offset, offset + size));
            markPairs(await this.infer(window), offset, mask);
            if (offset === last) {
                break;
            }
        }

        const spans: PhysicalSpan[] = [];
        for (let i = 0; i < mask.length; ) {
            const fromSample = mask.indexOf(1, i);
            if (fromSample < 0) {
                break;
            }
            const end = mask.indexOf(0, fromSample);
            i = end < 0 ? mask.length : end;
            spans.push({ fromSample, toSample: i });
        }
        return spans;
    }
}
