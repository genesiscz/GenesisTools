import { RATE, type Stereo } from "./dsp";

/** Samples in the 100 ms hop that every loudness window is made of. */
const HOP = RATE / 10;
const ABSOLUTE_GATE = -70;

export interface Loudness {
    /** Integrated loudness (ITU-R BS.1770-4), null for silence or a file under 400 ms. */
    lufs: number | null;
    /** Loudness range (EBU Tech 3342) in LU. */
    range: number;
    /** Loudness of the 3 s window that ends at each 100 ms hop. Shorter windows open the list. */
    shortTerm: Float32Array;
    /** What the sound reaches when it plays loud: one sounding moment (400 ms) in ten is louder. Silence does not count. */
    reach: number | null;
}

const toLufs = (power: number) => (power > 0 ? -0.691 + 10 * Math.log10(power) : Number.NEGATIVE_INFINITY);
const toPower = (lufs: number) => 10 ** ((lufs + 0.691) / 10);

/** K-weighted power of one channel, added into 100 ms hops. The coefficients are the ones the standard prints for 48 kHz. */
function weightedPower(channel: Float32Array, hops: Float64Array): void {
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    let z1 = 0;
    let z2 = 0;
    let hop = 0;
    let left = HOP;
    let sum = 0;

    for (let n = 0; n < channel.length; n++) {
        const x = channel[n];
        const y =
            1.53512485958697 * x -
            2.69169618940638 * x1 +
            1.19839281085285 * x2 +
            1.69065929318241 * y1 -
            0.73248077421585 * y2;
        const z = y - 2 * y1 + y2 + 1.99004745483398 * z1 - 0.99007225036621 * z2;
        x2 = x1;
        x1 = x;
        y2 = y1;
        y1 = y;
        z2 = z1;
        z1 = z;
        sum += z * z;

        if (--left === 0) {
            hops[hop++] += sum / HOP;
            sum = 0;
            left = HOP;
        }
    }
}

/** Mean power of the window of `size` hops that ends at each hop. */
function windows(hops: Float64Array, size: number): Float64Array {
    const out = new Float64Array(hops.length);
    let sum = 0;

    for (let i = 0; i < hops.length; i++) {
        sum += hops[i];

        if (i >= size) {
            sum -= hops[i - size];
        }

        out[i] = Math.max(0, sum) / Math.min(i + 1, size);
    }

    return out;
}

function gatedMean(powers: number[], relativeDb: number): number {
    const loud = powers.filter((power) => toLufs(power) > ABSOLUTE_GATE);

    if (loud.length === 0) {
        return 0;
    }

    const floor = toPower(toLufs(loud.reduce((sum, power) => sum + power, 0) / loud.length) - relativeDb);
    const kept = loud.filter((power) => power > floor);
    return kept.reduce((sum, power) => sum + power, 0) / Math.max(1, kept.length);
}

/** Loudness of a buffer in memory. The master searches its gain with it, without a file or a process per try. */
export function loudness(buffer: Stereo): Loudness {
    const hops = new Float64Array(Math.floor(buffer.left.length / HOP));
    weightedPower(buffer.left, hops);
    weightedPower(buffer.right, hops);
    const moments400 = [...windows(hops, 4)];
    const blocks = moments400.slice(3);
    const integrated = toLufs(gatedMean(blocks, 10));
    const three = windows(hops, 30);
    // Without a relative gate this is the plain mean of what passes the absolute gate, as EBU Tech 3342 asks.
    const floor = toLufs(gatedMean([...three.slice(29)], Number.POSITIVE_INFINITY)) - 20;
    const spread = [...three.slice(29)].map(toLufs).filter((value) => value > ABSOLUTE_GATE && value > floor);
    spread.sort((a, b) => a - b);
    const at = (share: number) => spread[Math.round((spread.length - 1) * share)] ?? 0;
    // Only a sound that is shorter than one full window is judged by the part of a window it fills.
    const moments = (blocks.length > 0 ? blocks : moments400).map(toLufs).filter((value) => value > ABSOLUTE_GATE);
    const loudest = moments.reduce((most, value) => Math.max(most, value), Number.NEGATIVE_INFINITY);
    const sounding = moments.filter((value) => value > loudest - 20).sort((a, b) => a - b);
    return {
        lufs: Number.isFinite(integrated) ? integrated : null,
        range: at(0.95) - at(0.1),
        shortTerm: Float32Array.from(three, toLufs),
        reach: sounding[Math.floor((sounding.length - 1) * 0.9)] ?? null,
    };
}
