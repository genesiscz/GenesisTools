import type { Why } from "../reasons";
import type { PreparedClip } from "./state";

/** One moment of a source, as every signal together rates it. */
export interface RatedMoment {
    momentId: string;
    /** Peaks are compared only inside one stream: a folder can hold clips of several. */
    stream: string;
    /** The second it is about. */
    peakSec: number;
    /** What most viewers cut out, when some made a clip of it. */
    clipped: { fromSec: number; toSec: number } | null;
    /** Where the story starts and ends that a reader found in the words. */
    story?: { fromSec: number; toSec: number };
    /** So much stands around the peak, because a person chose it. Absent: as the sound and the words say. */
    around?: { beforeSec: number; afterSec: number };
    /** What viewers call it, or null. */
    title: string | null;
    score: number;
    /** What kind of moment it is ("laugh", "shock", "loud", "clipped"), so that five picks are not one joke five times. */
    kind: string;
    reasons: string[];
    /** The parts of the score with their numbers. */
    why: Why[];
    /** The file it is made from, when the source is a folder of clips. */
    file: PreparedClip["file"];
}

export interface Choice {
    picks: RatedMoment[];
    /** Why there are fewer than asked for, or null. */
    note: string | null;
}

/** Two clips of one recording never show the same few minutes. */
export const APART_SEC = 180;
const SAME_KIND = 0.85;
/** Below this share of the best moment, or below the floor, a moment is weak. Fewer good clips beat a full number. */
const WEAK_SHARE = 0.4;
const WEAK_FLOOR = 4;

/** The best moments that differ from each other. `taken` already have a clip. */
export function chooseMoments(
    moments: readonly RatedMoment[],
    {
        count,
        taken = [],
        have = 0,
    }: {
        count: number;
        taken?: ReadonlyArray<Pick<RatedMoment, "stream" | "peakSec">>;
        /** So many clips are there already; the sentence counts them too. */
        have?: number;
    }
): Choice {
    const best = Math.max(0, ...moments.map((moment) => moment.score));
    let open = moments.filter((moment) => moment.score >= Math.max(WEAK_FLOOR, WEAK_SHARE * best));
    const picks: RatedMoment[] = [];

    while (picks.length < count) {
        const near = (moment: RatedMoment) =>
            [...taken, ...picks].some(
                (other) => other.stream === moment.stream && Math.abs(other.peakSec - moment.peakSec) < APART_SEC
            );
        const worth = (moment: RatedMoment) =>
            moment.score * SAME_KIND ** picks.filter((pick) => pick.kind === moment.kind).length;
        open = open.filter((moment) => !near(moment));
        const next = [...open].sort((a, b) => worth(b) - worth(a))[0];

        if (!next) {
            break;
        }

        picks.push(next);
    }

    const note =
        picks.length >= count
            ? null
            : moments.length === 0
              ? "Nothing stands out here: no clip of a viewer, no reaction in chat and no loud moment"
              : have + picks.length === 0
                ? "None of its moments is strong enough for a clip by itself"
                : `${have + picks.length} of ${have + count}: the other moments are weak, or a clip has them already`;
    return { picks: picks.sort((a, b) => b.score - a.score), note };
}
