// Contract of the pinned pyannote 3.0 graph at 16 kHz. Frame indices are local to the network window.
const frames = 589;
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
