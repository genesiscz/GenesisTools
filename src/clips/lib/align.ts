import { usualAndSpread } from "./signal";

/** Loudness windows this short place a cut within a frame or two. */
export const ALIGN_WINDOW_SEC = 0.05;
const QUIET_DB = -60;
const LOCAL_SEC = 0.5;
const MIN_OVERLAP_SEC = 6;
/** Two recordings of one moment share the voices and the game. Below this the match can be chance. */
const MIN_SCORE = 0.3;
/** The best place has to win clearly against every other place that is not beside it. */
const MIN_LEAD = 0.08;
const BESIDE_SEC = 0.5;

export interface Alignment {
    /** The time in the other movie is the time in this movie plus this. */
    offsetSec: number;
    /** The correlation there, -1..1. */
    score: number;
    sure: boolean;
}

/** Only the rise and fall of the sound: two streamers never set the same volume. */
function shape(levels: readonly number[], windowSec: number): number[] {
    const reach = Math.max(1, Math.round(LOCAL_SEC / windowSec));
    const heard = levels.map((db) => Math.max(QUIET_DB, db));
    return heard.map((db, index) => {
        const near = heard.slice(Math.max(0, index - reach), index + reach + 1);
        return db - near.reduce((sum, value) => sum + value, 0) / near.length;
    });
}

function correlation(a: readonly number[], b: readonly number[], shift: number, from: number, to: number): number {
    let sumA = 0;
    let sumB = 0;

    for (let i = from; i < to; i++) {
        sumA += a[i];
        sumB += b[i + shift];
    }

    const meanA = sumA / (to - from);
    const meanB = sumB / (to - from);
    let both = 0;
    let squareA = 0;
    let squareB = 0;

    for (let i = from; i < to; i++) {
        const x = a[i] - meanA;
        const y = b[i + shift] - meanB;
        both += x * y;
        squareA += x * x;
        squareB += y * y;
    }

    return squareA > 0 && squareB > 0 ? both / Math.sqrt(squareA * squareB) : 0;
}

/**
 * Where two recordings of one moment meet, by the cross-correlation of their loudness curves. `guessSec` is what the
 * clocks say; only places within `reachSec` of it are tried then. Undefined when no place has enough in common.
 */
export function alignLevels({
    levels,
    other,
    windowSec = ALIGN_WINDOW_SEC,
    guessSec = null,
    reachSec = 30,
}: {
    levels: readonly number[];
    other: readonly number[];
    windowSec?: number;
    guessSec?: number | null;
    reachSec?: number;
}): Alignment | undefined {
    const a = shape(levels, windowSec);
    const b = shape(other, windowSec);
    const least = Math.min(Math.round(MIN_OVERLAP_SEC / windowSec), Math.floor(Math.min(a.length, b.length) / 2));

    if (least < 2) {
        return undefined;
    }

    const middle = guessSec === null ? 0 : Math.round(guessSec / windowSec);
    const reach = guessSec === null ? Number.POSITIVE_INFINITY : Math.round(reachSec / windowSec);
    const places: Array<{ shift: number; score: number }> = [];

    for (
        let shift = Math.max(least - a.length, middle - reach);
        shift <= Math.min(b.length - least, middle + reach);
        shift++
    ) {
        const from = Math.max(0, -shift);
        const to = Math.min(a.length, b.length - shift);
        places.push({ shift, score: correlation(a, b, shift, from, to) });
    }

    const best = places.reduce<(typeof places)[number] | undefined>(
        (top, place) => (!top || place.score > top.score ? place : top),
        undefined
    );

    if (!best) {
        return undefined;
    }

    const beside = BESIDE_SEC / windowSec;
    const second = Math.max(
        -1,
        ...places.filter((place) => Math.abs(place.shift - best.shift) > beside).map((place) => place.score)
    );
    return {
        offsetSec: Math.round(best.shift * windowSec * 1000) / 1000,
        score: Math.round(best.score * 1000) / 1000,
        sure: best.score >= MIN_SCORE && best.score - second >= MIN_LEAD,
    };
}

/** Levels of one second are enough to find some places worth a closer look, and too coarse to choose among them. */
const COARSE_SEC = 1;
const COARSE_PLACES = 6;
const COARSE_APART_SEC = 5;
const CLOSE_SEC = 3;
/** A clip is the same sound as its recording and not another recording of the moment, so it has to fit almost wholly. */
const SAME_SOUND = 0.8;
/** The share of the clip that the recording must hold at a place; a fit of its last seconds says nothing of the rest. */
const LEAST_OF_CLIP = 0.9;

export interface FoundClip {
    /** The second of the recording at which the clip starts. */
    atSec: number;
    /** How well the two sounds fit there, -1..1. */
    score: number;
    /** False when nothing fits like the same sound, or when a second place fits as well. */
    sure: boolean;
}

/** The loudness of windows of `every` values, from the value `from` on. */
function coarser(levels: readonly number[], every: number, from: number): number[] {
    return Array.from({ length: Math.floor((levels.length - from) / every) }, (_, i) => {
        const own = levels.slice(from + i * every, from + (i + 1) * every);
        const power = own.reduce((sum, db) => sum + 10 ** (db / 10), 0) / Math.max(1, own.length);
        return Math.max(QUIET_DB, 10 * Math.log10(Math.max(power, 1e-9)));
    });
}

/** The places at which the level of each second goes up and down like the clip's, best first. */
function coarsePlaces(clip: readonly number[], perSecond: readonly number[], windowSec: number): number[] {
    const every = Math.round(COARSE_SEC / windowSec);
    const recording = perSecond.map((db) => Math.max(QUIET_DB, db));
    // The seconds of the clip begin somewhere inside the seconds of the recording.
    const places = [0, 0.25, 0.5, 0.75].flatMap((part) => {
        const own = coarser(clip, every, Math.round(part * every));
        const score = (at: number) => correlation(own, recording, at, 0, own.length);
        return own.length < 3
            ? []
            : Array.from({ length: Math.max(0, recording.length - own.length + 1) }, (_, at) => ({
                  atSec: at - part,
                  score: score(at),
              }));
    });
    const chosen: number[] = [];

    for (const { atSec } of places.sort((a, b) => b.score - a.score)) {
        if (chosen.every((other) => Math.abs(other - atSec) >= COARSE_APART_SEC)) {
            chosen.push(atSec);
        }

        if (chosen.length >= COARSE_PLACES) {
            break;
        }
    }

    return chosen;
}

/**
 * Where a clip lies in its recording, by the sound of both: for a clip whose site names no place, and to check one that
 * does. `perSecond` is the level of each second of the recording, which `find` keeps; `closeUp` answers the fine levels
 * of a few seconds of it (windows of `windowSec`), and it is asked for some places only.
 */
export async function findInRecording({
    clip,
    perSecond,
    closeUp,
    windowSec = ALIGN_WINDOW_SEC,
}: {
    clip: readonly number[];
    perSecond: readonly number[];
    closeUp: (fromSec: number, toSec: number) => Promise<readonly number[]>;
    windowSec?: number;
}): Promise<FoundClip | null> {
    const lengthSec = clip.length * windowSec;
    const found: FoundClip[] = [];

    for (const place of coarsePlaces(clip, perSecond, windowSec)) {
        const fromSec = Math.max(0, place - CLOSE_SEC);
        const other = await closeUp(fromSec, Math.min(perSecond.length, place + lengthSec + CLOSE_SEC));
        const fit = alignLevels({ levels: clip, other, windowSec });

        if (fit) {
            const shift = Math.round(fit.offsetSec / windowSec);
            const covered = Math.min(clip.length, other.length - shift) - Math.max(0, -shift);
            found.push({
                atSec: Math.round((fromSec + fit.offsetSec) * 100) / 100,
                score: fit.score,
                sure: fit.sure && covered >= clip.length * LEAST_OF_CLIP,
            });
        }
    }

    const [best] = found.sort((a, b) => b.score - a.score);

    if (!best) {
        return null;
    }

    // Two coarse places can be refined to the same one, and that one is no rival of itself.
    const second = found.find((place) => Math.abs(place.atSec - best.atSec) > BESIDE_SEC);
    const hasRival = second !== undefined && best.score - second.score < MIN_LEAD;
    return { ...best, sure: best.sure && best.score >= SAME_SOUND && !hasRival };
}

const SMOOTH_SEC = 0.6;
/** How much louder than usual the other one has to be, against this one, before the picture goes there. */
const LEAD_Z = 0.8;
const MIN_TURN_SEC = 1.2;
const JOIN_SEC = 0.6;
const FLOOR_DB = 3;

export interface Turn {
    fromSec: number;
    toSec: number;
}

/**
 * When the other one speaks. Each stream has its own voice louder than the friend's, so the stream that rises more above
 * its own usual level has the speaker.
 */
export function turnsOfOther({
    levels,
    other,
    offsetSec,
    windowSec = ALIGN_WINDOW_SEC,
}: {
    levels: readonly number[];
    other: readonly number[];
    offsetSec: number;
    windowSec?: number;
}): Turn[] {
    const reach = Math.max(1, Math.round(SMOOTH_SEC / 2 / windowSec));
    const smooth = (values: readonly number[]) =>
        values.map((_, index) => {
            const near = values.slice(Math.max(0, index - reach), index + reach + 1);
            return near.reduce((sum, value) => sum + Math.max(QUIET_DB, value), 0) / near.length;
        });
    const own = smooth(levels);
    const theirs = smooth(other);
    const shift = Math.round(offsetSec / windowSec);
    const turns: Turn[] = [];
    // Once for the whole track: each needs the median of every level of it.
    const usual = usualAndSpread(own);
    const theirUsual = usualAndSpread(theirs);
    const above = (db: number, { usual: middle, spread }: typeof usual) => (db - middle) / Math.max(spread, FLOOR_DB);

    for (const [index, db] of own.entries()) {
        const their = theirs[index + shift];

        if (their === undefined) {
            continue;
        }

        const lead = above(their, theirUsual) - above(db, usual);

        if (lead < LEAD_Z || their <= QUIET_DB + 10) {
            continue;
        }

        const fromSec = index * windowSec;
        const last = turns.at(-1);

        if (last && fromSec - last.toSec <= JOIN_SEC) {
            last.toSec = fromSec + windowSec;
        } else {
            turns.push({ fromSec, toSec: fromSec + windowSec });
        }
    }

    return turns
        .filter((turn) => turn.toSec - turn.fromSec >= MIN_TURN_SEC)
        .map((turn) => ({
            fromSec: Math.round(turn.fromSec * 1000) / 1000,
            toSec: Math.round(turn.toSec * 1000) / 1000,
        }));
}
