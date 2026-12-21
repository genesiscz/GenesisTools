import { fft } from "./spectrum";

const SIZE = 2048;
const FRAMES = 32;
const LEVELS = 10;
const TAU = Math.PI * 2;

/** One cycle of a sound at a table position, both 0 to 1. The builder removes its offset and evens its level. */
type Cycle = (phase: number, position: number) => number;

const saw = (phase: number) => 2 * (phase % 1) - 1;
/** A burst of a sine at `harmonic` that dies within the cycle: a formant that does not move with the note's phase. */
const grain = (phase: number, harmonic: number, width: number) =>
    Math.sin(TAU * phase * harmonic) * Math.exp(-phase * width) * Math.min(1, (1 - phase) * 8);

/**
 * Sounds that move. The position is the interesting control: put an LFO or a lane on it and the bass talks. Every
 * table is a formula, so there is nothing to download.
 */
const TABLES = {
    /** Sine to triangle to saw to square. */
    basic: (p, x) => {
        const shapes = [Math.sin(TAU * p), 1 - 4 * Math.abs(((p + 0.25) % 1) - 0.5), saw(p), p < 0.5 ? 1 : -1];
        const at = Math.min(2.999, x * 3);
        const low = Math.floor(at);
        return shapes[low] * (1 - at + low) + shapes[low + 1] * (at - low);
    },
    /** A sine that a faster sine bends more and more: soft to snarling. */
    growl: (p, x) => Math.sin(TAU * p + (0.3 + 5.5 * x) * Math.sin(TAU * 2 * p) + 2.2 * x * Math.sin(TAU * 5 * p)),
    /** Two formants that cross each other: "yoi". */
    yoi: (p, x) => grain(p, 2.5 + 7 * x, 3.2) + 0.7 * grain(p, 13 - 7.5 * x, 5) + 0.5 * Math.sin(TAU * p),
    /** A saw that restarts inside its own cycle. */
    sync: (p, x) => saw(p * (1 + 6 * x)) * (1 - p) ** 0.5,
    /** Bell-like overtones that crowd together. */
    metal: (p, x) => Math.sin(TAU * p + 3.4 * x * Math.sin(TAU * 7 * p) + (0.4 + 2 * x) * Math.sin(TAU * 3 * p + 1)),
    /** A sine folded on itself, up to nine times. */
    fold: (p, x) => Math.sin((Math.PI / 2) * (1 + 8 * x) * Math.sin(TAU * p)),
    /** A saw with a notch that walks up its overtones, like a phaser that follows the note. */
    hollow: (p, x) => saw(p) - saw(p + 0.03 + 0.46 * x),
    /** Steps, from sixteen down to two. */
    digital: (p, x) => {
        const steps = 16 - 14 * x;
        return Math.round(Math.sin(TAU * p + 1.5 * x * Math.sin(TAU * 4 * p)) * steps) / steps;
    },
    /** A reese in one cycle: saws at whole ratios that lean on each other. */
    teeth: (p, x) => Math.tanh((1 + 5 * x) * (saw(p) + 0.6 * saw(p * 2 + x) + 0.4 * saw(p * 3 + 0.3 + x * 2))),
} satisfies Record<string, Cycle>;

export type TableName = keyof typeof TABLES;
export const TABLE_NAMES = Object.keys(TABLES) as TableName[];

/** Frames at falling numbers of overtones, so a high note reads a copy that has none above half the sample rate. */
export class Wavetable {
    private readonly data = new Float32Array(LEVELS * FRAMES * (SIZE + 1));

    constructor(cycle: Cycle) {
        for (let frame = 0; frame < FRAMES; frame++) {
            const re = Float64Array.from({ length: SIZE }, (_, n) => cycle(n / SIZE, frame / (FRAMES - 1)));
            const im = new Float64Array(SIZE);
            fft(re, im);
            let power = 0;

            for (let bin = 1; bin < SIZE / 2; bin++) {
                power += re[bin] ** 2 + im[bin] ** 2;
            }

            // The level of a saw of height one, so a table can stand in for one.
            const scale = 0.577 / Math.sqrt((2 * power) / SIZE ** 2 || 1) / SIZE;

            for (let level = 0; level < LEVELS; level++) {
                const top = SIZE >> (level + 1);
                const partRe = new Float64Array(SIZE);
                const partIm = new Float64Array(SIZE);

                for (let bin = 1; bin < top; bin++) {
                    partRe[bin] = re[bin] * scale;
                    partRe[SIZE - bin] = re[SIZE - bin] * scale;
                    // The inverse transform is the forward one of the conjugate.
                    partIm[bin] = -im[bin] * scale;
                    partIm[SIZE - bin] = -im[SIZE - bin] * scale;
                }

                fft(partRe, partIm);
                const at = (level * FRAMES + frame) * (SIZE + 1);

                for (let n = 0; n <= SIZE; n++) {
                    this.data[at + n] = partRe[n % SIZE];
                }
            }
        }
    }

    /** The copy for a pitch, given in cycles per sample. */
    static level(step: number): number {
        return Math.min(LEVELS - 1, Math.max(0, Math.ceil(Math.log2(SIZE * step))));
    }

    read(phase: number, position: number, level: number): number {
        const frame = Math.min(0.99999, Math.max(0, position)) * (FRAMES - 1);
        const low = Math.floor(frame);
        const mix = frame - low;
        const x = phase * SIZE;
        const index = Math.floor(x);
        const between = x - index;
        const a = (level * FRAMES + low) * (SIZE + 1) + index;
        const b = a + SIZE + 1;
        const data = this.data;
        return (
            (data[a] + (data[a + 1] - data[a]) * between) * (1 - mix) +
            (data[b] + (data[b + 1] - data[b]) * between) * mix
        );
    }
}

const built = new Map<TableName, Wavetable>();

export function wavetable(name: string): Wavetable {
    const key = TABLE_NAMES.find((table) => table === name);

    if (!key) {
        throw new Error(`Unknown wavetable ${name}; choose ${TABLE_NAMES.join(", ")}`);
    }

    const table = built.get(key) ?? new Wavetable(TABLES[key]);
    built.set(key, table);
    return table;
}
