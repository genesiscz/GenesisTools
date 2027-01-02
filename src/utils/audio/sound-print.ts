import { fft } from "@genesiscz/utils/music/spectrum";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";

/**
 * A sound known again by how it sounds: after a new encoding, louder or quieter, cut shorter, or with music under it. The
 * loudest points of its spectrum are joined to pairs, and the same pairs at the same distance in time are the same sound. It
 * says nothing about who speaks: another recording of the same words is another sound.
 */

export const PRINT_RATE = 8_000;
const SIZE = 512;
const STEP = 128;
/** Below it a room hums, and above it a small encoder keeps nothing. */
const BINS = { from: 10, to: 240 };
/** A point is louder than everything this near to it: 96 ms and 160 Hz on each side. */
const NEAR = { frames: 6, bins: 10 };
/** Each point is joined to the next ones, at most a second later. */
const PAIRS = 6;
const APART = { least: 2, most: 63 };
/** Half a step: a cut can lie between two frames, and then every point moves a little. */
const SHIFTS = [0, STEP / 2];

export interface SoundPrint {
    /** Two tones and the time between them. */
    marks: Uint32Array;
    /** When each pair begins, in steps of 16 ms. */
    at: Uint32Array;
}

/** How loud every tone is in every frame, as a logarithm. */
function levelsOf(samples: Float32Array): Float32Array[] {
    const window = Float64Array.from({ length: SIZE }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / SIZE));
    const frames: Float32Array[] = [];
    const [re, im] = [new Float64Array(SIZE), new Float64Array(SIZE)];

    for (let start = 0; start + SIZE <= samples.length; start += STEP) {
        for (let n = 0; n < SIZE; n++) {
            re[n] = (samples[start + n] ?? 0) * (window[n] ?? 0);
        }

        im.fill(0);
        fft(re, im);
        frames.push(
            Float32Array.from({ length: BINS.to }, (_, bin) =>
                Math.log((re[bin] ?? 0) ** 2 + (im[bin] ?? 0) ** 2 + 1e-12)
            )
        );
    }

    return frames;
}

/** The largest value in a window around each place, in one direction. */
function largestAround(values: Float32Array, reach: number): Float32Array {
    const largest = new Float32Array(values.length);

    for (let index = 0; index < values.length; index++) {
        let most = Number.NEGATIVE_INFINITY;

        for (let at = Math.max(0, index - reach); at <= Math.min(values.length - 1, index + reach); at++) {
            most = Math.max(most, values[at] ?? most);
        }

        largest[index] = most;
    }

    return largest;
}

interface Point {
    frame: number;
    bin: number;
}

function pointsOf(levels: readonly Float32Array[]): Point[] {
    const wide = levels.map((level) => largestAround(level, NEAR.bins));
    const points: Point[] = [];

    for (const [frame, level] of levels.entries()) {
        for (let bin = BINS.from; bin < BINS.to; bin++) {
            const value = level[bin] ?? 0;

            // Silence has points too, and they are noise.
            if (value < -12 || value < (wide[frame]?.[bin] ?? 0)) {
                continue;
            }

            let isLoudest = true;

            for (
                let at = Math.max(0, frame - NEAR.frames);
                isLoudest && at <= Math.min(levels.length - 1, frame + NEAR.frames);
                at++
            ) {
                isLoudest = value >= (wide[at]?.[bin] ?? 0);
            }

            if (isLoudest) {
                points.push({ frame, bin });
            }
        }
    }

    return points;
}

/** The print of a mono sound at PRINT_RATE. */
export function soundPrint(samples: Float32Array): SoundPrint {
    const loudest = samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
    const points = loudest === 0 ? [] : pointsOf(levelsOf(samples.map((value) => value / loudest)));
    const marks: number[] = [];
    const at: number[] = [];

    for (const [index, one] of points.entries()) {
        let joined = 0;

        for (let next = index + 1; next < points.length && joined < PAIRS; next++) {
            const two = points[next];
            const apart = two ? two.frame - one.frame : 0;

            if (!two || apart > APART.most) {
                break;
            }

            if (apart >= APART.least) {
                marks.push((one.bin << 14) | (two.bin << 6) | apart);
                at.push(one.frame);
                joined += 1;
            }
        }
    }

    return { marks: Uint32Array.from(marks), at: Uint32Array.from(at) };
}

/** A sound in which others are looked for. */
export interface SoundIndex {
    /** For each half step: where each pair stands. */
    shifts: ReadonlyArray<ReadonlyMap<number, number[]>>;
}

export function indexSound(samples: Float32Array): SoundIndex {
    return {
        shifts: SHIFTS.map((shift) => {
            const { marks, at } = soundPrint(samples.subarray(shift));
            const places = new Map<number, number[]>();

            for (const [index, mark] of marks.entries()) {
                const known = places.get(mark);

                if (known) {
                    known.push(at[index] ?? 0);
                } else {
                    places.set(mark, [at[index] ?? 0]);
                }
            }

            return places;
        }),
    };
}

/** How many pairs of a known sound stand in another one at the same distance from each other. */
export function heardPairs(index: SoundIndex, print: SoundPrint): number {
    let best = 0;

    for (const places of index.shifts) {
        const offsets = new Map<number, number>();

        for (const [at, mark] of print.marks.entries()) {
            for (const place of places.get(mark) ?? []) {
                const offset = place - (print.at[at] ?? 0);
                offsets.set(offset, (offsets.get(offset) ?? 0) + 1);
            }
        }

        for (const [offset, count] of offsets) {
            best = Math.max(best, count + (offsets.get(offset + 1) ?? 0));
        }
    }

    return best;
}

/** Hands on the sound of a file as one track at PRINT_RATE, in the pieces that ffmpeg writes. None: it has no sound. */
async function decodeSound(path: string, onBytes: (bytes: Uint8Array) => unknown, signal?: AbortSignal): Promise<void> {
    const { status, stderr, error } = await boundedCommand({
        command: [
            ...["ffmpeg", "-v", "error", "-nostdin", "-threads", "2", "-i", path, "-vn", "-ac", "1"],
            ...["-ar", String(PRINT_RATE), "-f", "f32le", "-"],
        ],
        signal,
        timeoutMs: 10 * 60_000,
        streamOnly: true,
        onStdout: onBytes,
    });
    signal?.throwIfAborted();

    // A reader that failed leaves a clean exit behind it, and half a sound is not the sound.
    if (status === 0 && !error) {
        return;
    }

    if (status !== 0 && /does not contain any stream/.test(stderr)) {
        return;
    }

    throw new Error(`The sound of ${path} could not be read: ${stderr.slice(-300) || error?.message}`);
}

/** The whole sound of a file in memory, for a short one; empty when the file has no sound. */
export async function printSamples(path: string, signal?: AbortSignal): Promise<Float32Array> {
    const chunks: Uint8Array[] = [];
    await decodeSound(path, (chunk) => chunks.push(chunk.slice()), signal);
    const all = Buffer.concat(chunks);
    return new Float32Array(all.buffer.slice(all.byteOffset, all.byteOffset + all.length - (all.length % 4)));
}

/**
 * The sound of a file in windows of `size` samples, one every `step` samples, so a long file never is in memory as a
 * whole. The last windows are shorter. A window holds only while `onWindow` runs: the next one is written over it.
 */
export async function printWindows(
    path: string,
    { size, step, signal }: { size: number; step: number; signal?: AbortSignal },
    onWindow: (samples: Float32Array) => unknown
): Promise<void> {
    const window = new Float32Array(size);
    const bytes = new Uint8Array(window.buffer);
    let filled = 0;

    await decodeSound(
        path,
        async (chunk) => {
            for (let from = 0; from < chunk.length; ) {
                const taken = Math.min(chunk.length - from, bytes.length - filled);
                bytes.set(chunk.subarray(from, from + taken), filled);
                filled += taken;
                from += taken;

                if (filled === bytes.length) {
                    await onWindow(window);
                    window.copyWithin(0, step);
                    filled -= step * Float32Array.BYTES_PER_ELEMENT;
                }
            }
        },
        signal
    );

    if (filled >= Float32Array.BYTES_PER_ELEMENT) {
        await onWindow(window.subarray(0, Math.floor(filled / Float32Array.BYTES_PER_ELEMENT)));
    }
}
