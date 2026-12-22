import { fft } from "@genesiscz/utils/music/spectrum";

/**
 * The clock of a recorder sound piece against the source's recording. Both hear the same call, so the energy envelope
 * of the piece matches the envelope of the source's call channel at one lag; that lag is the piece's true second 0
 * on the transcript clock. Pure: the caller decodes the samples.
 */

/** How far from its stamp a piece is searched, each way. */
export const ALIGN_SEARCH_SEC = 3;
/** How much of a piece is matched: each lag costs one product per 10 ms of it, so the work stays bounded. */
export const ALIGN_MATCH_SEC = 54;
/** The envelope step: one energy value per 10 ms. */
const STEP_SEC = 0.01;
/** The peak's correlation must reach this (the envelopes are normalised, so 1 is a perfect match)… */
const CLEAR_SCORE = 0.5;
/** …and stand this far above the best lag outside its own neighbourhood. */
const CLEAR_MARGIN = 0.15;
/** Lags this close to the peak are its own shoulder, not a rival. */
const SHOULDER_STEPS = 10;
/** The piece must overlap the reference by at least this share of its length. */
const MIN_OVERLAP = 0.5;
/** A flat envelope (silence, a steady hum) has no shape to match. */
const MIN_SPREAD_DB = 3;

/** The log energy per step, normalised to mean 0 and spread 1; undefined when it is too flat to match. */
function envelope(samples: Float32Array, rate: number): Float32Array | undefined {
    const size = Math.max(1, Math.round(rate * STEP_SEC));
    const steps = Math.floor(samples.length / size);

    if (steps < 2) {
        return undefined;
    }

    const out = new Float32Array(steps);

    for (let step = 0; step < steps; step++) {
        let sum = 0;

        for (let index = step * size; index < (step + 1) * size; index++) {
            const value = samples[index] ?? 0;
            sum += value * value;
        }

        out[step] = 10 * Math.log10(sum / size + 1e-10);
    }

    let mean = 0;

    for (const value of out) {
        mean += value;
    }

    mean /= steps;
    let variance = 0;

    for (const value of out) {
        variance += (value - mean) ** 2;
    }

    const spread = Math.sqrt(variance / steps);

    if (spread < MIN_SPREAD_DB / 2) {
        return undefined;
    }

    for (let step = 0; step < steps; step++) {
        out[step] = ((out[step] ?? 0) - mean) / spread;
    }

    return out;
}

/** The transcript second the reference window starts at, for a piece stamped at `stampSec`. */
export function alignReferenceFromSec(stampSec: number): number {
    return Math.max(0, stampSec - ALIGN_SEARCH_SEC);
}

/**
 * The offset of a recorder piece against the source's call channel, by energy envelope, within plus or minus 3 s.
 * At most the first `ALIGN_MATCH_SEC` of the piece is matched.
 * `reference` holds the source channel from `alignReferenceFromSec(stampSec)` on, at the same `rate` as `piece`.
 * `clear` is false when no lag stands out (silence, a flat hum, two lags alike); `zeroSec` is then the stamp.
 */
export function alignPiece(options: { piece: Float32Array; reference: Float32Array; rate: number; stampSec: number }): {
    zeroSec: number;
    clear: boolean;
} {
    const { rate, stampSec } = options;
    const unclear = { zeroSec: stampSec, clear: false };
    // Only the start of a longer piece is matched, and only the reference a lag of it can reach.
    const piece = envelope(options.piece.subarray(0, Math.round(ALIGN_MATCH_SEC * rate)), rate);
    const reference = envelope(
        options.reference.subarray(0, Math.round((ALIGN_MATCH_SEC + 2 * ALIGN_SEARCH_SEC) * rate)),
        rate
    );

    if (!piece || !reference) {
        return unclear;
    }

    const stampStep = Math.round((stampSec - alignReferenceFromSec(stampSec)) / STEP_SEC);
    const maxLag = Math.round(ALIGN_SEARCH_SEC / STEP_SEC);
    const minOverlap = Math.ceil(piece.length * MIN_OVERLAP);
    const scores = new Map<number, number>();

    for (let lag = -maxLag; lag <= maxLag; lag++) {
        const start = stampStep + lag;
        const from = Math.max(0, -start);
        const to = Math.min(piece.length, reference.length - start);
        const overlap = to - from;

        if (overlap < minOverlap) {
            continue;
        }

        let sum = 0;

        for (let index = from; index < to; index++) {
            sum += (piece[index] ?? 0) * (reference[start + index] ?? 0);
        }

        scores.set(lag, sum / overlap);
    }

    let bestLag: number | undefined;
    let best = Number.NEGATIVE_INFINITY;

    for (const [lag, score] of scores) {
        if (score > best) {
            best = score;
            bestLag = lag;
        }
    }

    if (bestLag === undefined || best < CLEAR_SCORE) {
        return unclear;
    }

    let rival = Number.NEGATIVE_INFINITY;

    for (const [lag, score] of scores) {
        if (Math.abs(lag - bestLag) > SHOULDER_STEPS && score > rival) {
            rival = score;
        }
    }

    if (best - rival < CLEAR_MARGIN) {
        return unclear;
    }

    return { zeroSec: stampSec + bestLag * STEP_SEC, clear: true };
}

/**
 * The shape of a sound, for a search over a long time: how the level of each band changes, per 10 ms. The level alone
 * (`alignPiece`) finds one piece in six, because every speech rises and falls alike. The changes of eight bands found
 * 95 % of 2,800 pieces of a minute, and none at a wrong place, over two minutes each way.
 */
export interface SoundShape {
    /** `SHAPE_BANDS` values per step. */
    values: Float32Array;
    steps: number;
}

export const SHAPE_STEP_SEC = STEP_SEC;
const SHAPE_BANDS = 8;
/** The edges of the bands in Hz: the range of speech that every recorder and every call keeps. */
const BAND_EDGES_HZ = [100, 250, 400, 650, 1000, 1500, 2200, 3000, 3800];
const FRAME = 256;
const SHAPE_RATE = 8000;
/** A change is the mean of this many steps after a moment against as many before it. */
const CHANGE_STEPS = 3;
/** The measured limits of a match (see `SoundShape`): a wrong place never came nearer to them than 0.19 and 0.06. */
const SHAPE_SCORE = 0.2;
const SHAPE_MARGIN = 0.1;
const SHAPE_SHOULDER_STEPS = 30;
/** Where the reference is almost silent, a small part of its usual energy stands in for it, or noise would score. */
const QUIET_REFERENCE = 0.05;

/** `samples` at `rate`, a multiple of 8 kHz. */
export function soundShape(samples: Float32Array, rate: number): SoundShape {
    const skip = rate / SHAPE_RATE;
    const hop = Math.round(SHAPE_RATE * STEP_SEC);
    const steps = Math.floor(samples.length / skip / hop);
    const levels = new Float32Array(steps * SHAPE_BANDS);
    const edges = BAND_EDGES_HZ.map((hz) => Math.round((hz * FRAME) / SHAPE_RATE));
    const window = Float64Array.from({ length: FRAME }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / FRAME));
    const at = (index: number) => {
        let sum = 0;

        for (let n = index * skip; n < (index + 1) * skip; n++) {
            sum += samples[n] ?? 0;
        }

        return sum / skip;
    };
    const re = new Float64Array(FRAME);
    const im = new Float64Array(FRAME);

    // Both parts of one transform hold a frame of their own, which halves the work.
    for (let step = 0; step < steps; step += 2) {
        for (let n = 0; n < FRAME; n++) {
            re[n] = at(step * hop + n) * window[n]!;
            im[n] = at((step + 1) * hop + n) * window[n]!;
        }

        fft(re, im);

        for (let band = 0; band < SHAPE_BANDS; band++) {
            let first = 1e-9;
            let second = 1e-9;

            for (let bin = edges[band]!; bin < edges[band + 1]!; bin++) {
                const mirror = FRAME - bin;
                first += ((re[bin]! + re[mirror]!) ** 2 + (im[bin]! - im[mirror]!) ** 2) / 4;
                second += ((im[bin]! + im[mirror]!) ** 2 + (re[mirror]! - re[bin]!) ** 2) / 4;
            }

            levels[step * SHAPE_BANDS + band] = Math.log10(first);

            if (step + 1 < steps) {
                levels[(step + 1) * SHAPE_BANDS + band] = Math.log10(second);
            }
        }
    }

    const values = new Float32Array(levels.length);

    for (let step = CHANGE_STEPS; step < steps - CHANGE_STEPS; step++) {
        for (let band = 0; band < SHAPE_BANDS; band++) {
            let change = 0;

            for (let n = 0; n < CHANGE_STEPS; n++) {
                change += levels[(step + n) * SHAPE_BANDS + band]! - levels[(step - 1 - n) * SHAPE_BANDS + band]!;
            }

            values[step * SHAPE_BANDS + band] = change;
        }
    }

    return { values, steps };
}

/**
 * `steps` steps of a long sound from `fromStep` on, out of the shapes of its windows of `windowSteps` each. Where no
 * window has them (before second 0, after the end, a window that did not decode) the sound has no shape.
 */
export function joinShapes(options: {
    parts: ReadonlyArray<SoundShape | undefined>;
    fromStep: number;
    steps: number;
    windowSteps: number;
}): SoundShape {
    const { parts, fromStep, steps, windowSteps } = options;
    const values = new Float32Array(steps * SHAPE_BANDS);

    for (const [index, part] of parts.entries()) {
        const offset = index * windowSteps - fromStep;
        const from = Math.max(0, -offset);
        const to = Math.min(part?.steps ?? 0, windowSteps, steps - offset);

        if (part && to > from) {
            values.set(part.values.subarray(from * SHAPE_BANDS, to * SHAPE_BANDS), (from + offset) * SHAPE_BANDS);
        }
    }

    return { values, steps };
}

/** The energy of a shape from its start to each step. */
function runningEnergy({ values, steps }: SoundShape): Float64Array {
    const energy = new Float64Array(steps + 1);

    for (let step = 0; step < steps; step++) {
        let sum = 0;

        for (let band = 0; band < SHAPE_BANDS; band++) {
            sum += values[step * SHAPE_BANDS + band]! ** 2;
        }

        energy[step + 1] = energy[step]! + sum;
    }

    return energy;
}

/**
 * Where in `reference` the piece starts, in steps: a place from `fromStep` to `toStep`. Undefined when no place stands
 * out. A place counts when at least half of the piece lies inside the reference.
 */
export function findShape(options: {
    piece: SoundShape;
    reference: SoundShape;
    fromStep: number;
    toStep: number;
}): number | undefined {
    const { piece, reference, fromStep, toStep } = options;
    const pieceEnergy = runningEnergy(piece).at(-1)!;

    if (toStep < fromStep || !(pieceEnergy > 0)) {
        return undefined;
    }

    const length = toStep - fromStep + piece.steps;
    const size = 2 ** Math.ceil(Math.log2(length + 1));
    const sumRe = new Float64Array(size);
    const sumIm = new Float64Array(size);

    for (let band = 0; band < SHAPE_BANDS; band += 2) {
        const refRe = new Float64Array(size);
        const refIm = new Float64Array(size);
        const pieceRe = new Float64Array(size);
        const pieceIm = new Float64Array(size);

        for (let step = 0; step < length; step++) {
            const at = (fromStep + step) * SHAPE_BANDS + band;
            refRe[step] = reference.values[at] ?? 0;
            refIm[step] = reference.values[at + 1] ?? 0;
        }

        for (let step = 0; step < piece.steps; step++) {
            pieceRe[step] = piece.values[step * SHAPE_BANDS + band]!;
            pieceIm[step] = piece.values[step * SHAPE_BANDS + band + 1]!;
        }

        fft(refRe, refIm);
        fft(pieceRe, pieceIm);

        // The conjugate of the product, so the same transform goes back.
        for (let bin = 0; bin < size; bin++) {
            sumRe[bin] = sumRe[bin]! + refRe[bin]! * pieceRe[bin]! + refIm[bin]! * pieceIm[bin]!;
            sumIm[bin] = sumIm[bin]! - refIm[bin]! * pieceRe[bin]! + refRe[bin]! * pieceIm[bin]!;
        }
    }

    fft(sumRe, sumIm);
    const energy = runningEnergy(reference);
    const quiet = (energy.at(-1)! / Math.max(1, reference.steps)) * piece.steps * QUIET_REFERENCE;
    const scores = new Float64Array(toStep - fromStep + 1);
    let best = 0;

    for (let index = 0; index < scores.length; index++) {
        const from = Math.max(0, Math.min(reference.steps, fromStep + index));
        const to = Math.max(0, Math.min(reference.steps, fromStep + index + piece.steps));

        if (to - from < piece.steps * MIN_OVERLAP) {
            continue;
        }

        const under = pieceEnergy * Math.max(energy[to]! - energy[from]!, quiet);
        scores[index] = under > 0 ? sumRe[index]! / size / Math.sqrt(under) : 0;

        if (scores[index]! > scores[best]!) {
            best = index;
        }
    }

    const rival = scores.reduce(
        (most, score, index) => (Math.abs(index - best) > SHAPE_SHOULDER_STEPS ? Math.max(most, score) : most),
        0
    );
    return scores[best]! >= SHAPE_SCORE && scores[best]! - rival >= SHAPE_MARGIN ? fromStep + best : undefined;
}

/** How alike two shapes are over `steps` steps from their given starts: 1 is the same sound, about 0 another one. */
export function shapeAgreement(
    a: { shape: SoundShape; from: number },
    b: { shape: SoundShape; from: number },
    steps: number
): number {
    let both = 0;
    let left = 0;
    let right = 0;

    for (let index = 0; index < steps * SHAPE_BANDS; index++) {
        const x = a.shape.values[a.from * SHAPE_BANDS + index] ?? 0;
        const y = b.shape.values[b.from * SHAPE_BANDS + index] ?? 0;
        both += x * y;
        left += x * x;
        right += y * y;
    }

    return left > 0 && right > 0 ? both / Math.sqrt(left * right) : 0;
}
