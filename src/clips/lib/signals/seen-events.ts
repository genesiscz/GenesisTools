import type { FrameNumbers, PictureTrack, Seen } from "./picture-track";

export interface SeenFrame {
    frame: FrameNumbers;
    /** His face in it, or null when it was looked for and is not there. */
    seen: Seen | null;
}

/** Something that shows in one frame after the other. */
export interface SeenEvent {
    fromSec: number;
    toSec: number;
    peakSec: number;
    /** The highest value. */
    top: number;
    frames: number;
    /** False for a key frame that stands alone: ten seconds before it and after it nobody looked. */
    isClose: boolean;
}

/**
 * How much of a hand lies on his face; 0 when hands were looked for and none is there, null when nobody looked. The
 * reader writes no share for a frame without a hand.
 */
export const handOnFaceOf = ({ handOnFace, hands }: FrameNumbers): number | null =>
    handOnFace ?? (hands === 0 ? 0 : null);

/** Two frames that are further apart belong to two looks. */
const LONGEST_GAP_SEC = 0.7;

/** The frames in which somebody looked for his face, in stretches without a gap. */
export function looksOf(picture: PictureTrack): SeenFrame[][] {
    const looks: SeenFrame[][] = [];

    for (const [i, frame] of picture.frames.entries()) {
        if (frame.movesOnly) {
            continue;
        }

        const last = looks.at(-1);
        const item = { frame, seen: picture.seen[i] };

        if (last && frame.atSec - last[last.length - 1].frame.atSec <= LONGEST_GAP_SEC) {
            last.push(item);
        } else {
            looks.push([item]);
        }
    }

    return looks;
}

/**
 * Stretches in which a value reaches `open` and holds above `keep`. Over `gapSec` it may be lost: the landmark model
 * loses a face now and then.
 */
export function seenEvents({
    picture,
    value,
    open,
    keep,
    leastSec,
    gapSec = 0.5,
    endsUnderKeep = false,
}: {
    picture: PictureTrack;
    value: (item: SeenFrame) => number | null;
    open: number;
    keep: number;
    leastSec: number;
    gapSec?: number;
    /** For what has to stay: a value that was read under `keep` ends the run, and only an unread one is bridged. */
    endsUnderKeep?: boolean;
}): SeenEvent[] {
    return looksOf(picture).flatMap((look) => {
        const isClose = look.length > 1;
        const runs: SeenEvent[] = [];
        let isEnded = false;

        for (const item of look) {
            const now = item.frame.atSec;
            const read = value(item);
            const last = runs.at(-1);

            if (read === null || read < keep) {
                isEnded ||= endsUnderKeep && read !== null;
                continue;
            }

            if (!last || isEnded || now - last.toSec > gapSec) {
                isEnded = false;
                runs.push({ fromSec: now, toSec: now, peakSec: now, top: read, frames: 1, isClose });
                continue;
            }

            last.toSec = now;
            last.frames++;

            if (read > last.top) {
                last.top = read;
                last.peakSec = now;
            }
        }

        return runs.filter((run) => run.top >= open && (!isClose || run.toSec - run.fromSec >= leastSec));
    });
}
