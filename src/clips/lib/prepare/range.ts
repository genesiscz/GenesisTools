import { median } from "@genesiscz/utils/math";
import {
    type CutPoint,
    cutPoints,
    type Levels,
    type MomentRange,
    reactionEnd,
    type SpokenWord,
    snapCut,
} from "../cut-edges";

export const MIN_CLIP_SEC = 15;
export const MAX_CLIP_SEC = 60;
/** What a viewer needs before the moment to understand it, and the time a reaction needs to end. */
const LEAD = { least: 8, ideal: 18, most: 45, soft: 24 };
const TAIL = { least: 1.5, ideal: 3.5, most: 16, soft: 10 };
/** A cut moves at most so far from the second that a person chose, to a pause or the end of a sentence. */
const MOVES_SEC = 6;
const roomFor = (ideal: number, soft: number) => ({
    ...{ least: Math.max(0, ideal - MOVES_SEC), ideal, most: ideal + MOVES_SEC, soft },
});
/** The moment itself is never the last thing of the clip. */
const AFTER_PEAK_SEC = 4;
/** This far over the usual level the sound is a shout and not talk. */
const LOUD_DB = 5;

/** The loudest half second near a moment that chat or a viewer's clip placed only roughly; the same when nothing is loud. */
export function loudestNear(aboutSec: number, levels: Levels | null, { before = 12, after = 6 } = {}): number {
    if (!levels || levels.db.length === 0) {
        return aboutSec;
    }

    const usual = median([...levels.db]) ?? 0;
    const span = Math.max(1, Math.round(0.5 / levels.stepSec));
    let best = { atSec: aboutSec, db: usual + LOUD_DB };

    for (let i = 0; i + span <= levels.db.length; i++) {
        const atSec = levels.fromSec + (i + span / 2) * levels.stepSec;
        const db = levels.db.slice(i, i + span).reduce((sum, value) => sum + value, 0) / span;

        if (atSec >= aboutSec - before && atSec <= aboutSec + after && db > best.db) {
            best = { atSec, db };
        }
    }

    return best.atSec;
}

const BREATH_SEC = 0.4;
/** This far under the usual level nobody speaks. */
const BREATH_DB = 3;

/** The middle of the quietest breath near a second, or null when it is as loud as everything else. */
function breathNear(
    aboutSec: number,
    levels: Levels | null,
    { before, after }: { before: number; after: number }
): number | null {
    if (!levels || levels.db.length === 0) {
        return null;
    }

    const span = Math.max(1, Math.round(BREATH_SEC / levels.stepSec));
    let best = { atSec: aboutSec, db: (median([...levels.db]) ?? 0) - BREATH_DB };
    let found = false;

    for (let i = 0; i + span <= levels.db.length; i++) {
        const atSec = levels.fromSec + (i + span / 2) * levels.stepSec;
        const db = levels.db.slice(i, i + span).reduce((sum, value) => sum + value, 0) / span;

        if (atSec >= aboutSec - before && atSec <= aboutSec + after && db < best.db) {
            best = { atSec, db };
            found = true;
        }
    }

    return found ? round(best.atSec) : null;
}

/** A moment starts at least this long before it happens, and a little more is better than a cut in the middle. */
const SETUP_SEC = 5;
/** Leaves room for a cut that moves out to the next pause. */
const LONGEST_SPAN_SEC = 48;
const SHORTEST_SPAN_SEC = 18;

/**
 * Where a clip starts and ends when viewers made clips of the moment: what most of them cut out, moved to clean cuts.
 * They heard the joke, so they know that it ends with the third sentence after the crash and not with the crash.
 */
export function clippedRange({
    clipped,
    peakSec,
    levels,
    words,
    within,
}: {
    clipped: { fromSec: number; toSec: number };
    peakSec: number;
    levels: Levels | null;
    words: readonly SpokenWord[] | null;
    within: { fromSec: number; toSec: number };
}): MomentRange {
    const toSec = Math.min(clipped.toSec, within.toSec);
    const wanted = Math.min(clipped.fromSec, peakSec - SETUP_SEC, toSec - SHORTEST_SPAN_SEC);
    const fromSec = Math.max(within.fromSec, wanted, toSec - LONGEST_SPAN_SEC);
    const range = snapCut({ fromSec, toSec, words, levels, within });
    // A stream with music or a loud game has no real pause. Its quietest breath is still better than a cut in a word.
    const start = range.start === "rough" ? breathNear(range.fromSec, levels, { before: 3, after: 1 }) : null;
    const end = range.end === "rough" ? breathNear(range.toSec, levels, { before: 1, after: 3 }) : null;
    const first = start ?? range.fromSec;
    return {
        fromSec: first,
        toSec: Math.min(end ?? range.toSec, first + MAX_CLIP_SEC),
        start: start === null ? range.start : "pause",
        end: end === null ? range.end : "pause",
    };
}

/**
 * Where a clip about `peakSec` starts and ends: between two sentences, else in a pause, with enough before the moment
 * to understand it and with the whole reaction after it.
 */
export function momentRange({
    peakSec,
    levels,
    words,
    within,
    wish,
}: {
    peakSec: number;
    levels: Levels | null;
    words: readonly SpokenWord[] | null;
    /** What there is to cut from: the whole recording, or one downloaded file. */
    within: { fromSec: number; toSec: number };
    /** What a person wants around this kind of moment. The cut still moves to a pause or the end of a sentence. */
    wish?: { beforeSec: number; afterSec: number };
}): MomentRange {
    const lead = wish ? roomFor(wish.beforeSec, LEAD.soft) : LEAD;
    const tail = wish ? roomFor(wish.afterSec, TAIL.soft) : TAIL;
    // His seconds count from the peak; without them the clip ends with the reaction.
    const calm = wish ? peakSec : reactionEnd(peakSec, levels);
    const longest = wish ? Math.max(MAX_CLIP_SEC, wish.beforeSec + wish.afterSec + 2 * MOVES_SEC) : MAX_CLIP_SEC;
    const afterPeak = wish ? Math.min(AFTER_PEAK_SEC, wish.afterSec) : AFTER_PEAK_SEC;
    const cuts = cutPoints(words, levels);
    const starts = cuts
        .filter((cut) => cut.startSec >= within.fromSec && between(peakSec - cut.startSec, lead))
        .map((cut) => ({ atSec: cut.startSec, edge: cut.edge, worth: worth(cut, peakSec - cut.startSec, lead) }));
    const ends = cuts
        .filter(
            (cut) => cut.endSec <= within.toSec && cut.endSec - peakSec >= afterPeak && between(cut.endSec - calm, tail)
        )
        .map((cut) => ({ atSec: cut.endSec, edge: cut.edge, worth: worth(cut, cut.endSec - calm, tail) }));
    const rough = {
        start: { atSec: Math.max(within.fromSec, peakSec - lead.ideal), edge: "rough" as const, worth: -1 },
        end: {
            atSec: Math.min(within.toSec, Math.max(calm + tail.ideal, peakSec + afterPeak)),
            edge: "rough" as const,
            worth: -1,
        },
    };
    let best = { start: starts[0] ?? rough.start, end: ends[0] ?? rough.end };
    let top = Number.NEGATIVE_INFINITY;

    for (const start of [...starts, rough.start]) {
        for (const end of [...ends, rough.end]) {
            const length = end.atSec - start.atSec;

            if (length >= MIN_CLIP_SEC && length <= longest && start.worth + end.worth > top) {
                best = { start, end };
                top = start.worth + end.worth;
            }
        }
    }

    const fromSec = round(best.start.atSec);
    return {
        fromSec,
        toSec: round(Math.min(within.toSec, Math.max(best.end.atSec, fromSec + MIN_CLIP_SEC), fromSec + longest)),
        start: best.start.edge,
        end: best.end.edge,
    };
}

type Wish = typeof LEAD;
const between = (value: number, { least, most }: Wish) => value >= least && value <= most;
const worth = (cut: CutPoint, value: number, { ideal, soft }: Wish) => cut.strength - Math.abs(value - ideal) / soft;
const round = (sec: number) => Math.round(sec * 10) / 10;
