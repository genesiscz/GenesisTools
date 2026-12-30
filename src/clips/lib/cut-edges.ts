import { median } from "@genesiscz/utils/math";

/**
 * Where a cut may stand: between two sentences when words exist, else in a pause of the sound, and never inside the
 * laugh after a joke. Every cut of the clips (by hand, of a candidate, of a prepared moment) goes through here.
 */

/** The level of the sound in short steps, in seconds of the recording. */
export interface Levels {
    fromSec: number;
    stepSec: number;
    db: readonly number[];
}

export interface SpokenWord {
    fromSec: number;
    toSec: number;
    text: string;
}

/** `rough`: neither a sentence nor a pause was near, so the cut falls where the length asked for it. */
export type Edge = "sentence" | "pause" | "rough";

export interface MomentRange {
    fromSec: number;
    toSec: number;
    start: Edge;
    end: Edge;
}

const REACTION_GAP_SEC = 2.5;
const REACTION_MOST_SEC = 20;
const LOUD_OVER_USUAL_DB = 5;
const MIN_PAUSE_SEC = 0.3;
const SENTENCE_GAP_SEC = 0.5;
const ENDS_SENTENCE = /[.!?…]["“”'»)]*$/u;

export interface CutPoint {
    /** Where the clip ends when it ends here, and where it starts when it starts here. */
    endSec: number;
    startSec: number;
    /** 0..1: how clean the cut is. */
    strength: number;
    edge: Edge;
}

/** Between two sentences, or in a gap that a speaker leaves when the captions have no full stops. */
export function sentenceCuts(words: readonly SpokenWord[]): CutPoint[] {
    const cuts: CutPoint[] = [];

    for (let i = 0; i <= words.length; i++) {
        const before = words[i - 1];
        const after = words[i];
        const gap = before && after ? after.fromSec - before.toSec : 2;
        const full = before ? ENDS_SENTENCE.test(before.text.trim()) : true;

        if (!full && gap < SENTENCE_GAP_SEC) {
            continue;
        }

        const room = Math.max(0, gap);
        cuts.push({
            endSec: before ? before.toSec + Math.min(0.4, room / 2) : after ? after.fromSec : 0,
            startSec: after ? after.fromSec - Math.min(0.2, room / 2) : (before?.toSec ?? 0),
            strength: full ? 1 : Math.min(0.9, 0.4 + room / 3),
            edge: "sentence",
        });
    }

    return cuts;
}

/** Where the sound drops: a breath between two sentences. On a stream with music the drop is small, and counts less. */
export function pauseCuts({ fromSec, stepSec, db }: Levels): CutPoint[] {
    if (db.length === 0) {
        return [];
    }

    const usual = median([...db]) ?? 0;
    const low = [...db].sort((a, b) => a - b)[Math.floor(db.length * 0.2)];
    const line = Math.min(usual - 3, low);
    const cuts: CutPoint[] = [];

    for (let i = 0; i < db.length; i++) {
        if (db[i] > line) {
            continue;
        }

        let last = i;

        while (last + 1 < db.length && db[last + 1] <= line) {
            last++;
        }

        const length = (last - i + 1) * stepSec;

        if (length >= MIN_PAUSE_SEC) {
            const mean = db.slice(i, last + 1).reduce((sum, value) => sum + value, 0) / (last - i + 1);
            const begin = fromSec + i * stepSec;
            const end = fromSec + (last + 1) * stepSec;
            cuts.push({
                endSec: Math.min(end, begin + 0.4),
                startSec: Math.max(begin, end - 0.25),
                strength: 0.45 * Math.min(1, length / 0.8) + 0.45 * Math.min(1, (usual - mean) / 18),
                edge: "pause",
            });
        }

        i = last;
    }

    return cuts;
}

/** The last loud second of the reaction that starts at the peak. */
export function reactionEnd(peakSec: number, levels: Levels | null): number {
    if (!levels || levels.db.length === 0) {
        return peakSec;
    }

    const loud = (median([...levels.db]) ?? 0) + LOUD_OVER_USUAL_DB;
    let end = peakSec;

    for (const [index, db] of levels.db.entries()) {
        const atSec = levels.fromSec + (index + 1) * levels.stepSec;

        if (atSec <= peakSec || db < loud) {
            continue;
        }

        if (atSec - end > REACTION_GAP_SEC || atSec - peakSec > REACTION_MOST_SEC) {
            break;
        }

        end = atSec;
    }

    return end;
}

/** The cut points of a source: sentences when words exist, else pauses, else none. */
export function cutPoints(words: readonly SpokenWord[] | null, levels: Levels | null): CutPoint[] {
    if (words && words.length > 0) {
        return sentenceCuts(words);
    }

    return levels ? pauseCuts(levels) : [];
}

/** How far a cut may move from the asked second. Back a little for the context, and forward for the reaction. */
const START = { before: 8, after: 2 };
const END = { before: 2, after: 10 };
/** A reaction that runs over the end is heard from this long before it. */
const REACTION_BEFORE_SEC = 2;
const AFTER_REACTION_SEC = 1;

export interface SnappedCut {
    fromSec: number;
    toSec: number;
    start: Edge;
    end: Edge;
}

/**
 * The asked range moved to clean cuts near it. The end first covers a reaction that runs over it (the laugh after the
 * joke), then moves to the next sentence or pause. Where nothing clean is near, the asked second stays.
 */
export function snapCut({
    fromSec,
    toSec,
    words,
    levels,
    within,
}: {
    fromSec: number;
    toSec: number;
    words: readonly SpokenWord[] | null;
    levels: Levels | null;
    within: { fromSec: number; toSec: number };
}): SnappedCut {
    const cuts = cutPoints(words, levels);
    // Automatic captions have no full stops and no gaps, so a pause of the sound answers where they cannot.
    const spare = words && words.length > 0 && levels ? pauseCuts(levels) : [];
    // A reaction after the end counts only when it starts at once, so another loud part later is not swallowed.
    const calm = reactionEnd(toSec - REACTION_BEFORE_SEC, levels);
    const reacted = calm > toSec - AFTER_REACTION_SEC;
    const wanted = reacted ? calm + AFTER_REACTION_SEC : toSec;
    // No clean cut before the end of the reaction, as far as the range may reach it.
    const heard = reacted && calm <= within.toSec ? calm : -Infinity;
    const startNear = {
        atSec: fromSec,
        from: Math.max(within.fromSec, fromSec - START.before),
        to: fromSec + START.after,
    };
    const endNear = {
        atSec: wanted,
        from: Math.max(wanted - END.before, fromSec + 1, heard),
        to: Math.min(within.toSec, wanted + END.after),
    };
    const found = best(cuts, (cut) => cut.startSec, startNear) ?? best(spare, (cut) => cut.startSec, startNear);
    const end = best(cuts, (cut) => cut.endSec, endNear) ?? best(spare, (cut) => cut.endSec, endNear);
    const endSec = end?.atSec ?? Math.max(toSec, wanted);
    // The two edges are looked for apart, so a late start can pass an early end of a short part.
    const start = found && found.atSec > endSec - 1 ? undefined : found;
    return {
        // Rounded first, so that the rounding never carries an end past what may be cut.
        fromSec: Math.max(within.fromSec, round(start?.atSec ?? fromSec)),
        toSec: Math.min(within.toSec, round(endSec)),
        start: start?.edge ?? "rough",
        end: end?.edge ?? "rough",
    };
}

/** The strongest cut near a second: each second away costs a tenth, and a later start or an earlier end costs more. */
function best(
    cuts: readonly CutPoint[],
    secondOf: (cut: CutPoint) => number,
    { atSec, from, to }: { atSec: number; from: number; to: number }
): { atSec: number; edge: Edge } | undefined {
    const found = cuts
        .map((cut) => ({ cut, sec: secondOf(cut) }))
        .filter(({ sec }) => sec >= from && sec <= to)
        .map((item) => ({ ...item, worth: item.cut.strength - Math.abs(item.sec - atSec) / 10 }))
        .sort((a, b) => b.worth - a.worth)[0];
    return found ? { atSec: found.sec, edge: found.cut.edge } : undefined;
}

const round = (sec: number) => Math.round(sec * 10) / 10;
