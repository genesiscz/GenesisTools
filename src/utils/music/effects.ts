import { type Curve, gain, RATE, type Stereo, Svf } from "./dsp";
import { shapeOversampled } from "./oversample";
import { musicCheckpoint } from "./process";
import type { Effects, EqBand } from "./types";

const CONTROL = 32;

export function each(buffer: Stereo, run: (channel: Float32Array) => void): void {
    run(buffer.left);
    run(buffer.right);
}

/** 24 dB per octave low or high pass. A curve moves the cutoff over score time. */
export function filterPass(buffer: Stereo, type: "lowpass" | "highpass", cutoff: number | Curve): void {
    each(buffer, (channel) => {
        const stages = [new Svf(), new Svf()];

        for (let n = 0; n < channel.length; n++) {
            if (n % CONTROL === 0 && (n === 0 || typeof cutoff !== "number")) {
                const f = typeof cutoff === "number" ? cutoff : cutoff.at(n / RATE);
                stages[0].set(f, 0.541);
                stages[1].set(f, 1.307);
            }

            let sample = channel[n];

            for (const stage of stages) {
                stage.tick(sample);
                sample = type === "lowpass" ? stage.low : stage.high;
            }

            channel[n] = sample;
        }
    });
}

function biquad(band: EqBand): [number, number, number, number, number] {
    const a = 10 ** (band.gain / 40);
    const w = (2 * Math.PI * band.frequency) / RATE;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * (band.q ?? Math.SQRT1_2));
    const root = 2 * Math.sqrt(a) * alpha;
    let b: [number, number, number];
    let c: [number, number, number];

    if (band.type === "peak") {
        b = [1 + alpha * a, -2 * cos, 1 - alpha * a];
        c = [1 + alpha / a, -2 * cos, 1 - alpha / a];
    } else if (band.type === "lowshelf") {
        b = [a * (a + 1 - (a - 1) * cos + root), 2 * a * (a - 1 - (a + 1) * cos), a * (a + 1 - (a - 1) * cos - root)];
        c = [a + 1 + (a - 1) * cos + root, -2 * (a - 1 + (a + 1) * cos), a + 1 + (a - 1) * cos - root];
    } else {
        b = [a * (a + 1 + (a - 1) * cos + root), -2 * a * (a - 1 + (a + 1) * cos), a * (a + 1 + (a - 1) * cos - root)];
        c = [a + 1 - (a - 1) * cos + root, 2 * (a - 1 - (a + 1) * cos), a + 1 - (a - 1) * cos - root];
    }

    return [b[0] / c[0], b[1] / c[0], b[2] / c[0], c[1] / c[0], c[2] / c[0]];
}

export function equalize(buffer: Stereo, band: EqBand): void {
    const [b0, b1, b2, a1, a2] = biquad(band);
    each(buffer, (channel) => {
        let x1 = 0;
        let x2 = 0;
        let y1 = 0;
        let y2 = 0;

        for (let n = 0; n < channel.length; n++) {
            const x = channel[n];
            const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
            x2 = x1;
            x1 = x;
            y2 = y1;
            y1 = y;
            channel[n] = y;
        }
    });
}

function rms(buffer: Stereo): number {
    let sum = 0;

    for (let n = 0; n < buffer.left.length; n++) {
        sum += buffer.left[n] ** 2 + buffer.right[n] ** 2;
    }

    return Math.sqrt(sum / (2 * buffer.left.length));
}

type Shape = NonNullable<NonNullable<Effects["drive"]>["shape"]>;

const SHAPES: Record<Shape, (x: number) => number> = {
    tanh: Math.tanh,
    hard: (x) => Math.max(-1, Math.min(1, x)),
    fold: Math.sin,
    // One side bends earlier than the other, which adds the even overtones of a valve.
    tube: (x) => (x >= 0 ? Math.tanh(x) : Math.tanh(x * 0.7) / 0.7),
};

export function saturate(buffer: Stereo, options: NonNullable<Effects["drive"]>): void {
    const before = rms(buffer);
    const drive = gain(options.amount);
    const mix = options.mix ?? 1;
    const shape = SHAPES[options.shape ?? "tanh"];

    if (mix === 0) {
        return;
    }

    each(buffer, (channel) => {
        // The dry part stays out of the oversampling filters, which take a little off the top.
        const dry = mix < 1 ? channel.slice() : undefined;
        shapeOversampled(channel, (x) => shape(x * drive));

        if (dry) {
            for (let n = 0; n < channel.length; n++) {
                channel[n] = dry[n] * (1 - mix) + channel[n] * mix;
            }
        }
    });
    const after = rms(buffer);

    if (after > 0 && before > 0) {
        scale(buffer, before / after);
    }
}

export function scale(buffer: Stereo, factor: number): void {
    each(buffer, (channel) => {
        for (let n = 0; n < channel.length; n++) {
            channel[n] *= factor;
        }
    });
}

export function crush(buffer: Stereo, options: NonNullable<Effects["crush"]>): void {
    const steps = options.bits ? 2 ** (options.bits - 1) : 0;
    const hold = Math.max(1, Math.round(options.hold ?? 1));
    each(buffer, (channel) => {
        let held = 0;

        for (let n = 0; n < channel.length; n++) {
            if (n % hold === 0) {
                held = steps ? Math.round(channel[n] * steps) / steps : channel[n];
            }

            channel[n] = held;
        }
    });
}

export function compress(buffer: Stereo, options: NonNullable<Effects["compressor"]>): void {
    const attack = Math.exp(-1 / ((options.attack / 1000) * RATE));
    const release = Math.exp(-1 / ((options.release / 1000) * RATE));
    const makeup = gain(options.makeup ?? 0);
    const mix = options.mix ?? 1;
    let envelope = 0;

    for (let n = 0; n < buffer.left.length; n++) {
        const peak = Math.max(Math.abs(buffer.left[n]), Math.abs(buffer.right[n]));
        envelope = peak > envelope ? peak + (envelope - peak) * attack : peak + (envelope - peak) * release;
        const over = 20 * Math.log10(Math.max(envelope, 1e-9)) - options.threshold;
        const squeezed = over > 0 ? gain(-over * (1 - 1 / options.ratio)) * makeup : makeup;
        const factor = 1 + (squeezed - 1) * mix;
        buffer.left[n] *= factor;
        buffer.right[n] *= factor;
    }
}

/** How fast ducked echoes come back after the sound, and how long the delay remembers how loud the sound was. */
const DUCK_RELEASE_SECONDS = 0.12;
const DUCK_MEMORY_SECONDS = 4;

export function delay(buffer: Stereo, options: NonNullable<Effects["delay"]>): void {
    const length = Math.max(1, Math.round(options.time * RATE));
    const leftLine = new Float32Array(length);
    const rightLine = new Float32Array(length);
    const damp = options.lowpass ? 1 - Math.exp((-2 * Math.PI * options.lowpass) / RATE) : 1;
    let leftState = 0;
    let rightState = 0;
    const duckBy = options.duck ?? 0;
    // The level of the dry sound, and the level it had in the last seconds: their ratio says whether it plays now.
    const fall = Math.exp(-1 / (DUCK_RELEASE_SECONDS * RATE));
    const forget = Math.exp(-1 / (DUCK_MEMORY_SECONDS * RATE));
    let level = 0;
    let usual = 1e-6;

    for (let n = 0; n < buffer.left.length; n++) {
        const at = n % length;
        const leftOut = leftLine[at];
        const rightOut = rightLine[at];
        const leftIn = options.pingPong
            ? (buffer.left[n] + buffer.right[n]) * 0.5 + rightOut * options.feedback
            : buffer.left[n] + leftOut * options.feedback;
        const rightIn = options.pingPong ? leftOut * options.feedback : buffer.right[n] + rightOut * options.feedback;
        leftState += (leftIn - leftState) * damp;
        rightState += (rightIn - rightState) * damp;
        leftLine[at] = leftState;
        rightLine[at] = rightState;
        let wet = options.mix;

        if (duckBy > 0) {
            level = Math.max(Math.abs(buffer.left[n]), Math.abs(buffer.right[n]), level * fall);
            usual = Math.max(level, usual * forget, 1e-6);
            wet *= 1 - duckBy * Math.min(1, (2 * level) / usual);
        }

        buffer.left[n] += leftOut * wet;
        buffer.right[n] += rightOut * wet;
    }
}

export function widen(buffer: Stereo, width: number, monoBelow?: number): void {
    const filter = monoBelow ? [new Svf(), new Svf()] : undefined;
    filter?.[0].set(monoBelow ?? 0, 0.541);
    filter?.[1].set(monoBelow ?? 0, 1.307);

    for (let n = 0; n < buffer.left.length; n++) {
        const mid = (buffer.left[n] + buffer.right[n]) * 0.5;
        let side = (buffer.left[n] - buffer.right[n]) * 0.5 * width;

        if (filter) {
            filter[0].tick(side);
            filter[1].tick(filter[0].high);
            side = filter[1].high;
        }

        buffer.left[n] = mid + side;
        buffer.right[n] = mid - side;
    }
}

/** The dip is complete at each trigger, because an offline render can start the attack before the hit. */
export function duck(buffer: Stereo, options: NonNullable<Effects["duck"]>, triggers: number[]): void {
    const total = buffer.left.length;
    const curve = new Float32Array(total).fill(1);
    const attack = Math.max(1, Math.round(((options.attack ?? 3) / 1000) * RATE));
    const hold = Math.round(((options.hold ?? 20) / 1000) * RATE);
    const release = Math.max(1, Math.round((options.release / 1000) * RATE));

    // One trigger per frame, in time order. A dip never rises after its hit, so the next trigger is as deep from its own
    // hit onward and each dip only runs until then.
    const hits = [...new Set(triggers.map((seconds) => Math.round(seconds * RATE)))].sort((a, b) => a - b);

    for (const [index, hit] of hits.entries()) {
        const until = Math.min(hold + release, (hits[index + 1] ?? Number.POSITIVE_INFINITY) - hit);

        for (let k = -attack; k < until; k++) {
            const n = hit + k;

            if (n < 0 || n >= total) {
                continue;
            }

            const amount =
                k < 0 ? 1 + k / attack : k < hold ? 1 : 0.5 + 0.5 * Math.cos((Math.PI * (k - hold)) / release);
            curve[n] = Math.min(curve[n], 1 - options.depth * amount);
        }
    }

    for (let n = 0; n < total; n++) {
        buffer.left[n] *= curve[n];
        buffer.right[n] *= curve[n];
    }
}

/** The chain in its fixed order. The room send is the mixer's job. */
export async function applyEffects(options: {
    buffer: Stereo;
    effects: Effects;
    lanes: Map<string, Curve>;
    triggers: (part: string) => number[];
}): Promise<void> {
    const { buffer, effects, lanes } = options;
    const highpass = lanes.get("highpass") ?? effects.highpass;
    const lowpass = lanes.get("lowpass") ?? effects.lowpass;

    if (highpass !== undefined) {
        await musicCheckpoint();
        filterPass(buffer, "highpass", highpass);
    }

    if (lowpass !== undefined) {
        await musicCheckpoint();
        filterPass(buffer, "lowpass", lowpass);
    }

    for (const band of effects.eq ?? []) {
        await musicCheckpoint();
        equalize(buffer, band);
    }

    if (effects.drive) {
        await musicCheckpoint();
        saturate(buffer, effects.drive);
    }

    if (effects.crush) {
        await musicCheckpoint();
        crush(buffer, effects.crush);
    }

    if (effects.compressor) {
        await musicCheckpoint();
        compress(buffer, effects.compressor);
    }

    if (effects.delay) {
        await musicCheckpoint();
        delay(buffer, effects.delay);
    }

    if (effects.width !== undefined || effects.monoBelow !== undefined) {
        await musicCheckpoint();
        widen(buffer, effects.width ?? 1, effects.monoBelow);
    }

    if (effects.duck) {
        await musicCheckpoint();
        duck(buffer, effects.duck, effects.duck.by.flatMap(options.triggers));
    }

    if (effects.gain) {
        await musicCheckpoint();
        scale(buffer, gain(effects.gain));
    }
}
