import type { Box, FactsFile } from "./facts";
import { cropOf, type HeadFact, headsIn, MIN_PERSON_HEAD, middleOf } from "./layout";

/**
 * Two people in one picture. The camera shows both when they fit into the crop, else the one who moves the mouth, and
 * while both speak or laugh and do not fit, the picture is split: one above the other.
 */

/** Heads are read a few times a second; the mouth of a speaker changes between them, a closed one does not. */
const AROUND_SEC = 1;
const TALKING = 0.12;
/** The other one has to talk this long, and the camera has to have stayed this long, before it changes sides. */
const SWITCH_SEC = 0.6;
const HOLD_SEC = 1.2;
const MIN_SPLIT_SEC = 1.5;
const JOIN_SEC = 1;
/** Both heads with a little air have to fit into the crop. */
const FIT = 0.9;
/** A split half shows this much of the movie's height around the head. */
const HALF_HEIGHT = 0.75;

export interface TwoFrame {
    atSec: number;
    left: HeadFact;
    right: HeadFact;
    fits: boolean;
    /** How much each mouth moves around this moment. */
    talk: { left: number; right: number };
}

const spread = (values: readonly number[]) => {
    if (values.length < 2) {
        return 0;
    }

    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
};

/** From where to where the two boxes reach together. */
const spanOf = (a: Box, b: Box) => ({ from: Math.min(a.x, b.x), to: Math.max(a.x + a.width, b.x + b.width) });

/** The frames with two people large enough to be people, sides told apart by where they stand. */
export function twoPeople(
    facts: FactsFile,
    shown: number,
    isPerson: (head: HeadFact) => boolean = ({ box }) => box.height >= MIN_PERSON_HEAD
): TwoFrame[] {
    const frames = new Map<number, HeadFact[]>();

    for (const head of headsIn(facts, 0, facts.durationSec)) {
        if (isPerson(head)) {
            frames.set(head.atSec, [...(frames.get(head.atSec) ?? []), head]);
        }
    }

    const pairs = [...frames]
        .filter(([, heads]) => heads.length >= 2)
        .map(([atSec, heads]) => {
            const [left, right] = [...heads]
                .sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height)
                .slice(0, 2)
                .sort((a, b) => a.box.x - b.box.x);
            const both = spanOf(left.box, right.box);
            const fits = both.to - both.from <= shown * FIT;
            return { atSec, left, right, fits };
        })
        .sort((a, b) => a.atSec - b.atSec);

    // The pairs are in the order of time, so the two ends of the window only move on.
    let low = 0;
    let high = 0;

    return pairs.map((pair) => {
        while (pair.atSec - pairs[low].atSec > AROUND_SEC) {
            low++;
        }

        while (high < pairs.length && pairs[high].atSec - pair.atSec <= AROUND_SEC) {
            high++;
        }

        const near = pairs.slice(low, high);
        const mouths = (side: "left" | "right") =>
            near.flatMap((other) => (other[side].mouthOpen === null ? [] : [other[side].mouthOpen]));
        return { ...pair, talk: { left: spread(mouths("left")), right: spread(mouths("right")) } };
    });
}

/** Where the camera points in each frame with two people, in the middle of both or on the one who speaks. */
export function followTalker(frames: readonly TwoFrame[]): Map<number, number> {
    const targets = new Map<number, number>();
    let side: "left" | "right" | undefined;
    let sinceSwitch = 0;
    let wanted: { side: "left" | "right"; fromSec: number } | undefined;

    for (const frame of frames) {
        const louder = frame.talk.right > frame.talk.left ? "right" : "left";
        const speaks = Math.max(frame.talk.left, frame.talk.right) >= TALKING ? louder : undefined;

        if (frame.fits) {
            // Also while both are seen, the other one has to talk on without a break.
            wanted = wanted?.side === speaks ? wanted : undefined;
            const both = spanOf(frame.left.box, frame.right.box);
            // The middle of what has to be seen, not of the two heads: a wide one would be cut off.
            targets.set(frame.atSec, (both.from + both.to) / 2);
            continue;
        }

        if (side === undefined) {
            side = speaks ?? (frame.left.box.height >= frame.right.box.height ? "left" : "right");
            sinceSwitch = frame.atSec;
        } else if (speaks === undefined || speaks === side) {
            wanted = undefined;
        } else {
            wanted = wanted?.side === speaks ? wanted : { side: speaks, fromSec: frame.atSec };

            if (frame.atSec - wanted.fromSec >= SWITCH_SEC && frame.atSec - sinceSwitch >= HOLD_SEC) {
                side = speaks;
                sinceSwitch = frame.atSec;
                wanted = undefined;
            }
        }

        targets.set(frame.atSec, middleOf(frame[side].box).x);
    }

    return targets;
}

export interface Split {
    fromSec: number;
    toSec: number;
    top: Box;
    bottom: Box;
}

/** The stretches where both speak and do not fit: each gets one half of the picture. */
export function splitStretches(
    frames: readonly TwoFrame[],
    {
        source,
        canvas,
        reactions = [],
    }: {
        source: { width: number; height: number };
        canvas: { width: number; height: number };
        /** Laughs and shouts: then both react, whatever one mouth does. */
        reactions?: ReadonlyArray<{ fromSec: number; toSec: number }>;
    }
): Split[] {
    const stretches: TwoFrame[][] = [];

    for (const frame of frames) {
        const reacting = reactions.some((item) => frame.atSec >= item.fromSec && frame.atSec <= item.toSec);

        if (frame.fits || (!reacting && Math.min(frame.talk.left, frame.talk.right) < TALKING)) {
            continue;
        }

        const last = stretches.at(-1);

        if (last && frame.atSec - (last.at(-1)?.atSec ?? 0) <= JOIN_SEC) {
            last.push(frame);
        } else {
            stretches.push([frame]);
        }
    }

    const aspect = canvas.width / (canvas.height / 2);
    const half = (frames: readonly TwoFrame[], side: "left" | "right") => {
        const middles = frames.map((frame) => middleOf(frame[side].box));
        const centre = {
            x: middles.reduce((sum, point) => sum + point.x, 0) / middles.length,
            y: middles.reduce((sum, point) => sum + point.y, 0) / middles.length,
        };
        const within = {
            x: 0,
            y: Math.max(0, Math.min(1 - HALF_HEIGHT, centre.y - HALF_HEIGHT / 2)),
            width: 1,
            height: HALF_HEIGHT,
        };
        return cropOf({ within, aspect, centre, source });
    };

    return stretches.flatMap((stretch) => {
        const fromSec = stretch[0].atSec;
        const toSec = stretch.at(-1)?.atSec ?? fromSec;

        if (toSec - fromSec < MIN_SPLIT_SEC) {
            return [];
        }

        return [{ fromSec, toSec, top: half(stretch, "left"), bottom: half(stretch, "right") }];
    });
}
