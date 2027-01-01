import type { CandidatesFile } from "../candidates";
import type { Moment } from "../find-score";
import type { Why } from "../reasons";
import { round } from "../signals/series";
import { savedReading } from "./reader";
import type { ReadMoment } from "./reader-check";
import type { NoTrack, RecordingTrack } from "./recording-track";
import { momentsOfWords, type WordRange } from "./word-moments";

/** Which senses choose the moments of a recording: what is said, what is seen and heard, or all of it. */
export const MOMENTS_BY = ["both", "words", "signals"] as const;
export type MomentsBy = (typeof MOMENTS_BY)[number];

/** The part of a reason that a reader gave. */
export const READER_SIGNAL = "reader";
/** A moment with the full score of a reader stands above what a good moment of the chat gets. */
const READER_WEIGHT = 24;
/** Below this the reader itself says that it is nothing for a stranger. */
const LEAST_SCORE = 4;

/** What a person reads about the words of a recording: where they come from, or what they would cost. */
export function wordsNote(track: RecordingTrack | NoTrack): NonNullable<CandidatesFile["words"]> {
    return track.from === null
        ? { from: null, say: track.say, workSec: track.workSec }
        : { from: track.from, say: `The words come from ${track.say}.`, workSec: null };
}

function momentOfRead(read: ReadMoment): Moment {
    const { fromSec, toSec, why: say, quoteSec, quote, hook, context, parts } = read;
    const score = Math.min(1, read.score / 10);
    const why: Why = {
        ...{ signal: READER_SIGNAL, reason: "said", score: round(score), weight: READER_WEIGHT, count: null },
        ...{ fromSec, toSec, say },
    };
    return {
        fromSec: Math.floor(fromSec),
        toSec: Math.ceil(toSec),
        peakSec: Math.round(quoteSec),
        kind: "told",
        score: Math.round(score * READER_WEIGHT * 10) / 10,
        reasons: [say, `he says: "${quote}"`],
        why: [why],
        told: { quote, quoteSec, hook, context, parts },
        ...(hook ? { title: hook } : {}),
    };
}

/** The moments of the words: what a reader chose when the recording was read, else what the words alone show. */
export function momentsOfTrack(vodId: string, track: RecordingTrack, range: WordRange): Moment[] {
    const { fromSec, toSec, limit } = range;
    const alone = momentsOfWords(track.lines, range);
    const read = (savedReading(vodId)?.moments ?? [])
        .filter((moment) => moment.score >= LEAST_SCORE && moment.quoteSec >= fromSec && moment.quoteSec < toSec)
        .map(momentOfRead);
    const isRead = (moment: Moment) =>
        read.some((other) => moment.peakSec >= other.fromSec - 5 && moment.peakSec <= other.toSec + 5);
    return [...read, ...alone.filter((moment) => !isRead(moment))].sort((a, b) => b.score - a.score).slice(0, limit);
}
