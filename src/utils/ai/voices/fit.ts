import { pcm16, samplesOfWav, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { RECORDING_RATE } from "./recording";

/** Pieces of speech put together into one recording that a learner takes. Pure: no file is read or written here. */

export const GAP_SEC = 0.35;
const TARGET_RMS = 0.1;
const PEAK_AT_MOST = 0.98;

/** The best whole pieces that fit: they are taken in their order, which is the best first, and one too long is passed. */
export function choosePieces(lengthsSec: readonly number[], atMostSec: number, gapSec = GAP_SEC): number[] {
    const chosen: number[] = [];
    let total = 0;

    for (const [at, length] of lengthsSec.entries()) {
        const next = total + (chosen.length > 0 ? gapSec : 0) + length;

        if (next <= atMostSec) {
            chosen.push(at);
            total = next;
        }
    }

    return chosen;
}

export function rmsOf(samples: Float32Array): number {
    let sum = 0;

    for (const value of samples) {
        sum += value * value;
    }

    return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0;
}

/** Makes a piece as loud as every other one, and never so loud that its peak is cut. */
export function atOneLoudness(samples: Float32Array): Float32Array {
    const rms = rmsOf(samples);
    const peak = samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);

    if (rms === 0) {
        return samples;
    }

    const gain = Math.min(TARGET_RMS / rms, PEAK_AT_MOST / peak);
    return samples.map((value) => value * gain);
}

/** The pieces one after another with silence between them, and where each one stands, in seconds. */
export function joinPieces(pieces: readonly Float32Array[], rate = RECORDING_RATE) {
    const gap = Math.round(GAP_SEC * rate);
    const length = pieces.reduce((sum, piece) => sum + piece.length, 0) + gap * Math.max(0, pieces.length - 1);
    const samples = new Float32Array(length);
    const spans: { fromSec: number; toSec: number }[] = [];
    let at = 0;

    for (const piece of pieces) {
        samples.set(piece, at);
        spans.push({ fromSec: at / rate, toSec: (at + piece.length) / rate });
        at += piece.length + gap;
    }

    return { samples, spans };
}

export const wavOfSamples = (samples: Float32Array): Buffer => wavOfPcm16(pcm16([samples]), RECORDING_RATE);

/** Cuts the pieces of a joined recording, which we wrote ourselves, and joins the ones that fit a learner. */
export function fitRecording(
    wav: Buffer,
    spans: readonly { fromSec: number; toSec: number }[],
    atMostSec: number
): Buffer {
    const samples = samplesOfWav(wav, RECORDING_RATE);

    if (!samples) {
        throw new Error("The recording of the library cannot be read");
    }

    const chosen = choosePieces(
        spans.map(({ fromSec, toSec }) => toSec - fromSec),
        atMostSec
    );
    const pieces = chosen.map((index) => {
        const { fromSec, toSec } = spans[index];
        return samples.subarray(Math.round(fromSec * RECORDING_RATE), Math.round(toSec * RECORDING_RATE));
    });

    if (pieces.length === 0) {
        throw new Error("No piece of this recording is short enough for this model");
    }

    return wavOfSamples(joinPieces(pieces).samples);
}
