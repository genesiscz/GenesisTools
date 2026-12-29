import { inMs, type TrackLine } from "./track";

/**
 * The same evening on another site. A streamer cuts his recording into uploads, leaves pauses out and changes the
 * loudness, so one shift for all of it is not enough: each block of the upload is placed alone, and blocks that agree
 * are one part.
 */

/** A part of an upload that plays without a cut. Its second `s` is the second `s + shiftSec` of the recording. */
export interface TwinPart {
    fromSec: number;
    toSec: number;
    shiftSec: number;
    /** 0..1: how alike both sounds are there. */
    score: number;
}

const BLOCK_SEC = 90;
const STEP_SEC = 30;
/** Levels of one voice through two encoders fit with 0.9 and more; two different evenings stay below 0.5. */
const LEAST_SCORE = 0.72;
/** The next best place must be clearly worse, or a stretch of silence would fit anywhere. */
const LEAST_LEAD = 0.1;
const SAME_SHIFT_SEC = 1;
/** One block that agrees with nobody is a chance hit. */
const LEAST_BLOCKS = 2;
/** Second by second around a cut: so much of it has to fit. */
const EDGE_SEC = 12;
const EDGE_FITS = 0.5;

/** For each start the mean and the spread of the next `size` values. */
function rolling(levels: readonly number[], size: number): { mean: Float64Array; spread: Float64Array } {
    const count = Math.max(0, levels.length - size + 1);
    const mean = new Float64Array(count);
    const spread = new Float64Array(count);
    let sum = 0;
    let squares = 0;

    for (let at = 0; at < levels.length; at++) {
        sum += levels[at];
        squares += levels[at] ** 2;

        if (at >= size) {
            sum -= levels[at - size];
            squares -= levels[at - size] ** 2;
        }

        if (at >= size - 1) {
            const start = at - size + 1;
            mean[start] = sum / size;
            spread[start] = Math.sqrt(Math.max(0, squares / size - (sum / size) ** 2));
        }
    }

    return { mean, spread };
}

/** Sound below this is a waiting screen or a muted part, and fits every other silence. */
const FLOOR_DB = -60;
const heard = (levels: readonly number[]) => levels.map((db) => Math.max(FLOOR_DB, db));

interface Placed {
    atSec: number;
    shiftSec: number;
    score: number;
    sure: boolean;
}

function placeBlock(
    block: readonly number[],
    recording: readonly number[],
    whole: ReturnType<typeof rolling>,
    atSec: number
): Placed | null {
    const size = block.length;
    const own = rolling(block, size);

    if (own.spread[0] < 1) {
        return null;
    }

    let best = { at: 0, score: -1 };
    const scores = new Float32Array(whole.mean.length);

    for (let at = 0; at < scores.length; at++) {
        if (whole.spread[at] < 1) {
            continue;
        }

        let product = 0;

        for (let index = 0; index < size; index++) {
            product += block[index] * recording[at + index];
        }

        const score = (product / size - own.mean[0] * whole.mean[at]) / (own.spread[0] * whole.spread[at]);
        scores[at] = score;

        if (score > best.score) {
            best = { at, score };
        }
    }

    let second = 0;

    for (let at = 0; at < scores.length; at++) {
        if (Math.abs(at - best.at) > 5 && scores[at] > second) {
            second = scores[at];
        }
    }

    const sure = best.score >= LEAST_SCORE && best.score - second >= LEAST_LEAD;
    return { atSec, shiftSec: best.at - atSec, score: best.score, sure };
}

/** The second of a recording at which a short piece of sound starts, or null. Two blocks of it have to agree. */
export function placeOnce(pieceDb: readonly number[], recordingDb: readonly number[]): number | null {
    const recording = heard(recordingDb);
    const piece = heard(pieceDb);

    if (piece.length < 2 * BLOCK_SEC || recording.length < BLOCK_SEC) {
        return null;
    }

    const whole = rolling(recording, BLOCK_SEC);
    const placed = [0, BLOCK_SEC / 2, BLOCK_SEC]
        .map((at) => placeBlock(piece.slice(at, at + BLOCK_SEC), recording, whole, at))
        .filter((block) => block?.sure)
        .map((block) => block?.shiftSec ?? 0);
    return (
        placed.find((shift, index) =>
            placed.some((other, at) => at > index && Math.abs(other - shift) <= SAME_SHIFT_SEC)
        ) ?? null
    );
}

/** Pieces of an upload that all stand at one shift: nothing was cut out between them, so it is one part. */
export function oneShift(places: ReadonlyArray<{ atSec: number; foundSec: number | null }>): number | null {
    const shifts = places.map(({ atSec, foundSec }) => (foundSec === null ? null : foundSec - atSec));
    const [first] = shifts;
    const isOne =
        first !== null &&
        first !== undefined &&
        shifts.every((shift) => shift !== null && Math.abs(shift - first) <= SAME_SHIFT_SEC);
    return isOne ? first : null;
}
/** How alike both sounds are around one second of the upload with a shift. */
function fits(upload: readonly number[], recording: readonly number[], fromSec: number, toSec: number, shift: number) {
    let count = 0;
    let [a, b, aa, bb, ab] = [0, 0, 0, 0, 0];

    for (let at = Math.max(0, fromSec); at < Math.min(upload.length, toSec); at++) {
        const other = recording[at + shift];

        if (other === undefined) {
            continue;
        }

        count++;
        a += upload[at];
        b += other;
        aa += upload[at] ** 2;
        bb += other ** 2;
        ab += upload[at] * other;
    }

    const spread = Math.sqrt(Math.max(0, aa / count - (a / count) ** 2) * Math.max(0, bb / count - (b / count) ** 2));
    return count > 3 && spread > 0 ? (ab / count - (a / count) * (b / count)) / spread : 0;
}

/** The second at which the upload jumps from one shift to the next. */
function jumpBetween(
    upload: readonly number[],
    recording: readonly number[],
    { from, to, before, after }: { from: number; to: number; before: number; after: number }
): number {
    let best = { atSec: Math.round((from + to) / 2), worth: Number.NEGATIVE_INFINITY };

    for (let at = Math.max(0, from); at <= to; at++) {
        const worth =
            fits(upload, recording, at - EDGE_SEC, at, before) + fits(upload, recording, at, at + EDGE_SEC, after);

        if (worth > best.worth) {
            best = { atSec: at, worth };
        }
    }

    return best.atSec;
}

/** The first and the last block start on a fixed step; the part goes on as long as both sounds stay alike. */
function growOut(parts: TwinPart[], upload: readonly number[], recording: readonly number[]): void {
    const [first, last] = [parts[0], parts.at(-1)];

    while (first && first.fromSec > 0) {
        const from = Math.max(0, first.fromSec - EDGE_SEC);

        if (fits(upload, recording, from, first.fromSec, first.shiftSec) < EDGE_FITS) {
            break;
        }

        first.fromSec = from;
    }

    while (last && last.toSec < upload.length) {
        const to = Math.min(upload.length, last.toSec + EDGE_SEC);

        if (fits(upload, recording, last.toSec, to, last.shiftSec) < EDGE_FITS) {
            break;
        }

        last.toSec = to;
    }
}
/** The parts of an upload that stand in the recording, from the level of each second of both. */
export function twinParts(uploadDb: readonly number[], recordingDb: readonly number[]): TwinPart[] {
    const upload = heard(uploadDb);
    const recording = heard(recordingDb);

    if (upload.length < BLOCK_SEC || recording.length < BLOCK_SEC) {
        return [];
    }

    const whole = rolling(recording, BLOCK_SEC);
    const placed: Placed[] = [];

    for (let at = 0; at + BLOCK_SEC <= upload.length; at += STEP_SEC) {
        const block = placeBlock(upload.slice(at, at + BLOCK_SEC), recording, whole, at);

        if (block?.sure) {
            placed.push(block);
        }
    }

    const groups: Placed[][] = [];

    for (const block of placed) {
        const last = groups.at(-1)?.at(-1);

        if (last && Math.abs(last.shiftSec - block.shiftSec) <= SAME_SHIFT_SEC) {
            groups.at(-1)?.push(block);
        } else {
            groups.push([block]);
        }
    }

    const parts = groups
        .filter((group) => group.length >= LEAST_BLOCKS)
        .map((group) => {
            const counts = Map.groupBy(group, (block) => block.shiftSec);
            const [shiftSec] = [...counts].sort((a, b) => b[1].length - a[1].length)[0];
            return {
                fromSec: group[0].atSec,
                toSec: (group.at(-1)?.atSec ?? 0) + BLOCK_SEC,
                shiftSec,
                score: Math.round((group.reduce((sum, block) => sum + block.score, 0) / group.length) * 100) / 100,
            };
        });

    // The blocks over a cut fit nowhere, so the gap between two parts belongs to both until the cut is found in it.
    for (let index = 0; index + 1 < parts.length; index++) {
        const [now, next] = [parts[index], parts[index + 1]];
        const jump = jumpBetween(upload, recording, {
            from: Math.min(now.toSec, next.fromSec),
            to: Math.max(now.toSec, next.fromSec),
            before: now.shiftSec,
            after: next.shiftSec,
        });
        now.toSec = jump;
        next.fromSec = jump;
    }

    growOut(parts, upload, recording);
    return parts;
}

/** The lines of an upload on the clock of the recording. A line that stands in no part is left out. */
export function linesOfTwin(lines: readonly TrackLine[], parts: readonly TwinPart[]): TrackLine[] {
    return lines
        .flatMap((line) => {
            const part = parts.find(({ fromSec, toSec }) => line.fromSec >= fromSec && line.fromSec < toSec);
            return part ? [movedLine(line, part.shiftSec)] : [];
        })
        .sort((a, b) => a.fromSec - b.fromSec);
}

function movedLine(line: TrackLine, bySec: number): TrackLine {
    const move = <T extends { fromSec: number; toSec: number }>(item: T): T => ({
        ...item,
        fromSec: inMs(item.fromSec + bySec),
        toSec: inMs(item.toSec + bySec),
    });
    return {
        ...move(line),
        marks: line.marks.map((mark) => ({ ...mark, atSec: inMs(mark.atSec + bySec) })),
        words: line.words?.map(move) ?? null,
    };
}

/** How much of the recording the uploads cover, 0..1. */
export function coveredShare(parts: readonly TwinPart[], durationSec: number): number {
    const covered = parts.reduce((sum, part) => sum + part.toSec - part.fromSec, 0);
    return durationSec > 0 ? Math.min(1, covered / durationSec) : 0;
}
