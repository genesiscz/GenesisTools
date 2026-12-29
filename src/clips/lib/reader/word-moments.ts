import type { Moment } from "../find-score";
import type { Why } from "../reasons";
import type { TrackLine } from "./track";
import { factsOfTrack, type Hit, WORD_SIGNALS, type WordSignal } from "./word-signals";

/**
 * Moments from the words alone, without a model: each half minute against the usual of the same evening. It finds where
 * people react to something; whether a stranger understands it, only a reader can say (reader.ts).
 */

const WINDOW_SEC = 30;
const STEP_SEC = 5;
/** So far above the usual, in units of a random count, is a full score. */
const FULL_Z = 3;
/** Two moments of one story are one. */
const APART_SEC = 45;
const LEAST_SCORE = 2;
const MOST_REASONS = 3;
/** The set-up stands before the first sign, and the pay-off needs a breath. */
const LEAD_SEC = 14;
const TAIL_SEC = 4;
const LONGEST_SEC = 45;
const SHORTEST_SEC = 15;

interface Found {
    signal: WordSignal;
    hits: Hit[];
    usual: number;
}

export interface WordWindow {
    fromSec: number;
    score: number;
    parts: Array<{ signal: WordSignal; share: number; hits: Hit[] }>;
}

/** The hits of one window: half a minute from its start, and never past the end of the asked range. */
const inside = (hits: readonly Hit[], { fromSec, toSec }: { fromSec: number; toSec: number }) => {
    let low = 0;
    let high = hits.length;

    while (low < high) {
        const middle = (low + high) >> 1;

        if (hits[middle].atSec < fromSec) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    let end = low;

    while (end < hits.length && hits[end].atSec < fromSec + WINDOW_SEC && hits[end].atSec <= toSec) {
        end++;
    }

    return hits.slice(low, end);
};

/** 0..1: how unusual so many are in half a minute of this evening. */
function shareOf(count: number, { signal, usual }: Found): number {
    return count < signal.least ? 0 : Math.min(1, Math.max(0, (count - usual) / Math.sqrt(usual + 1) / FULL_Z));
}

/** Every half minute of a range with its score. The usual comes from the whole evening. */
export function wordWindows(
    lines: readonly TrackLine[],
    { fromSec, toSec, levels = null }: { fromSec: number; toSec: number; levels?: readonly number[] | null }
): WordWindow[] {
    const track = factsOfTrack(lines, levels);
    const spokenSec = Math.max(WINDOW_SEC, (lines.at(-1)?.toSec ?? 0) - (lines[0]?.fromSec ?? 0));
    const found = WORD_SIGNALS.map((signal): Found => {
        const hits = signal.find(track).sort((a, b) => a.atSec - b.atSec);
        return { signal, hits, usual: (hits.length * WINDOW_SEC) / spokenSec };
    });
    const windows: WordWindow[] = [];

    for (let at = fromSec; at < toSec - STEP_SEC; at += STEP_SEC) {
        const parts = found.flatMap((row) => {
            const hits = inside(row.hits, { fromSec: at, toSec });
            const share = shareOf(
                hits.reduce((sum, hit) => sum + hit.worth, 0),
                row
            );
            return share > 0 ? [{ signal: row.signal, share, hits }] : [];
        });
        windows.push({
            fromSec: at,
            parts,
            score: parts.reduce((sum, { signal, share }) => sum + signal.weight * share, 0),
        });
    }

    return windows;
}

const round = (value: number) => Math.round(value * 10) / 10;

function momentOf({ parts, score }: WordWindow, { fromSec, toSec }: { fromSec: number; toSec: number }): Moment {
    const ranked = [...parts].sort((a, b) => b.signal.weight * b.share - a.signal.weight * a.share);
    // The signs that people make afterwards say where it is over; the last laugh belongs to it.
    const seconds = ranked
        .filter(({ signal, share }) => signal.weight * share >= 0.5)
        .flatMap(({ hits }) => hits.map(({ atSec }) => atSec))
        .sort((a, b) => a - b);
    const [first, last] = [seconds[0], seconds.at(-1) ?? seconds[0]];
    const peak = ranked[0].hits[Math.floor(ranked[0].hits.length / 2)].atSec;
    const to = Math.min(toSec, last + TAIL_SEC);
    const from = Math.max(fromSec, Math.min(first - LEAD_SEC, to - SHORTEST_SEC), to - LONGEST_SEC);
    const why = ranked.slice(0, MOST_REASONS).map(
        ({ signal, share, hits }): Why => ({
            signal: signal.id,
            reason: signal.reason,
            score: Math.round(share * 100) / 100,
            weight: signal.weight,
            count: hits.length,
            fromSec: round(from),
            toSec: round(to),
            say: signal.say(hits.length, hits),
        })
    );
    return {
        fromSec: Math.round(from),
        toSec: Math.round(to),
        peakSec: Math.round(peak),
        kind: ranked[0].signal.id,
        score: round(score),
        reasons: why.map(({ say }) => say),
        why,
    };
}

export interface WordRange {
    fromSec: number;
    toSec: number;
    limit: number;
    /** The level of each second from the start of the recording, when its sound was loaded. */
    levels?: readonly number[] | null;
}

/** The moments that the words show, the best first. */
export function momentsOfWords(lines: readonly TrackLine[], { fromSec, toSec, limit, levels }: WordRange): Moment[] {
    const windows = wordWindows(lines, { fromSec, toSec, levels })
        .filter(({ score }) => score >= LEAST_SCORE)
        .sort((a, b) => b.score - a.score || a.fromSec - b.fromSec);
    const chosen: WordWindow[] = [];

    for (const window of windows) {
        if (chosen.length >= limit) {
            break;
        }

        if (chosen.every((other) => Math.abs(other.fromSec - window.fromSec) >= APART_SEC)) {
            chosen.push(window);
        }
    }

    return chosen.map((window) => momentOf(window, { fromSec, toSec }));
}
