import { gain, RATE, type Stereo, stereo } from "./dsp";
import { filterPass } from "./effects";
import { musicCheckpoint } from "./process";

export interface HallOptions {
    /** Seconds until the tail is 60 dB down. */
    decay: number;
    /** 0 to 1: how far apart the walls stand. */
    size?: number;
    /** 0 to 1: how fast the high end of the tail dies. */
    damp?: number;
    /** Milliseconds before the room answers. */
    predelay?: number;
    highpass?: number;
    lowpass?: number;
    /** 0 to 1: how much of the tail comes back an octave up. */
    shimmer?: number;
}

/** Line lengths in milliseconds at full size. They share no common factor in samples, so no echo stands out. */
const LINES = [31.71, 37.11, 43.53, 47.89, 53.17, 61.31, 67.87, 73.43];
const DIFFUSERS = [4.77, 3.59, 12.73, 9.31];
const TAPS_MS = [7.3, 11.9, 17.1, 23.7, 29.3, 41.1];
const CHECKPOINT_SAMPLES = 1 << 16;

class Allpass {
    private readonly line: Float32Array;
    private at = 0;

    constructor(
        samples: number,
        private readonly feedback: number
    ) {
        this.line = new Float32Array(Math.max(1, Math.round(samples)));
    }

    tick(input: number): number {
        const held = this.line[this.at];
        const value = input - held * this.feedback;
        this.line[this.at] = value;
        this.at = this.at === this.line.length - 1 ? 0 : this.at + 1;
        return held + value * this.feedback;
    }
}

/** Two crossfaded read heads over a short loop that play it at double speed. */
function octaveUp(input: Float32Array): Float32Array {
    const grain = 4096;
    const out = new Float32Array(input.length);

    for (let n = grain; n < input.length; n++) {
        const phase = n % grain;
        const other = (phase + grain / 2) % grain;
        const first = Math.sin((Math.PI * phase) / grain) ** 2;
        out[n] = input[n - grain + phase] * first + input[n - grain + other] * (1 - first);
    }

    return out;
}

/**
 * A feedback delay network: eight lines, one lossless mixing matrix, a damped loss per line that gives every line the
 * same decay time, and slow movement of the read heads so the tail does not ring like metal. Answers the wet signal.
 */
export async function hall(input: Stereo, options: HallOptions): Promise<Stereo> {
    if (options.shimmer) {
        const first = await hall(input, { ...options, shimmer: 0 });
        const lift = { left: octaveUp(first.left), right: octaveUp(first.right) };
        const second = await hall(lift, { ...options, shimmer: 0, predelay: 0 });

        for (let n = 0; n < first.left.length; n++) {
            first.left[n] += second.left[n] * options.shimmer;
            first.right[n] += second.right[n] * options.shimmer;
        }

        return first;
    }

    const total = input.left.length;
    const out = stereo(total);
    const scale = 0.35 + 0.65 * (options.size ?? 0.7);
    const predelay = Math.round(((options.predelay ?? 0) / 1000) * RATE);
    const lengths = LINES.map((ms) => Math.round((ms / 1000) * RATE * scale));
    const lines = lengths.map((length) => new Float32Array(length + 64));
    const heads = new Int32Array(8);
    const losses = lengths.map((length) => gain((-60 * length) / RATE / options.decay));
    const damp = 0.05 + 0.75 * (options.damp ?? 0.4);
    const held = new Float64Array(8);
    const reads = new Float64Array(8);
    const diffusers = [0, 1].map(() =>
        DIFFUSERS.map((ms, i) => new Allpass((ms / 1000) * RATE * scale, i < 2 ? 0.72 : 0.6))
    );
    const taps = TAPS_MS.map((ms, i) => ({
        at: predelay + Math.round((ms / 1000) * RATE * scale),
        level: 0.5 * 0.82 ** i * (i % 2 ? -1 : 1),
        side: i % 2,
    }));
    const swing = new Float64Array(8);

    for (let n = 0; n < total; n++) {
        if (n % CHECKPOINT_SAMPLES === 0) {
            await musicCheckpoint();
        }

        if (n % 32 === 0) {
            for (let i = 0; i < 8; i++) {
                swing[i] = 9 * Math.sin((n / RATE) * 2 * Math.PI * (0.31 + i * 0.083) + i * 1.7);
            }
        }

        const from = n - predelay;
        let left = from >= 0 ? input.left[from] : 0;
        let right = from >= 0 ? input.right[from] : 0;

        for (const stage of diffusers[0]) {
            left = stage.tick(left);
        }

        for (const stage of diffusers[1]) {
            right = stage.tick(right);
        }

        let sum = 0;

        for (let i = 0; i < 8; i++) {
            const line = lines[i];
            const position = heads[i] - lengths[i] - swing[i] + line.length * 2;
            const whole = Math.floor(position);
            const mix = position - whole;
            const a = line[whole % line.length];
            const b = line[(whole + 1) % line.length];
            const raw = a + (b - a) * mix;
            held[i] += (raw - held[i]) * (1 - damp);
            reads[i] = held[i] * losses[i];
            sum += reads[i];
        }

        // Householder: every line hears all the others, and no energy is made or lost.
        const share = sum / 4;

        for (let i = 0; i < 8; i++) {
            const line = lines[i];
            line[heads[i]] = reads[i] - share + (i % 2 ? right : left) * 0.35;
            heads[i] = heads[i] === line.length - 1 ? 0 : heads[i] + 1;
        }

        let earlyLeft = 0;
        let earlyRight = 0;

        for (const tap of taps) {
            const at = n - tap.at;

            if (at < 0) {
                continue;
            }

            if (tap.side) {
                earlyRight += input.left[at] * tap.level;
            } else {
                earlyLeft += input.right[at] * tap.level;
            }
        }

        out.left[n] = reads[0] - reads[2] + reads[4] - reads[6] + 0.4 * (reads[1] + reads[5]) + earlyLeft * 0.5;
        out.right[n] = reads[1] - reads[3] + reads[5] - reads[7] + 0.4 * (reads[0] + reads[4]) + earlyRight * 0.5;
    }

    if (options.highpass) {
        filterPass(out, "highpass", options.highpass);
    }

    if (options.lowpass) {
        filterPass(out, "lowpass", options.lowpass);
    }

    return out;
}
