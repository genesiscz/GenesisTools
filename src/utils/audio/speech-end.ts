import { samplesOfWav } from "./wav";

const LAST_SEC = 0.03;
const PART_SEC = 0.05;

const powerOf = (samples: Float32Array) => samples.reduce((sum, value) => sum + value * value, 0) / samples.length;

/**
 * How many dB the last 30 ms of speech lie under its loudest 50 ms. A sentence that was spoken to its end fades by 30 dB
 * and more; a take that stops inside a sound does not. Null: silence, or another file than a WAV of one channel with
 * 16 bits.
 */
export function fadeAtEnd(wav: Buffer): number | null {
    const rate = wav.length >= 28 ? wav.readUInt32LE(24) : 0;
    const samples = samplesOfWav(wav, rate);
    const part = Math.round(rate * PART_SEC);

    if (!samples || samples.length < part || part === 0) {
        return null;
    }

    let loudest = 0;

    for (let at = 0; at + part <= samples.length; at += part) {
        loudest = Math.max(loudest, powerOf(samples.subarray(at, at + part)));
    }

    if (loudest === 0) {
        return null;
    }

    const last = powerOf(samples.subarray(-Math.max(1, Math.round(rate * LAST_SEC))));
    return last === 0 ? Number.POSITIVE_INFINITY : 10 * Math.log10(loudest / last);
}
