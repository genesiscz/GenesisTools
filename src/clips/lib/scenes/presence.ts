import type { Box } from "../facts";
import { sidesOf } from "./lines";
import { type Picture, SIZE } from "./pictures";
import { someOf } from "./window-finder";

/**
 * What a camera window looks like behind the person: the points of the room that do not change. The same points in
 * another picture say whether the window is there. A person who moves changes nothing about them, and neither does a
 * game behind the window that is as dark as its edge.
 */
export interface Room {
    points: Uint32Array;
    values: Float32Array;
    /** 0..1: the part of the box that stands still. */
    still: number;
}

/** A point stands still when it differs from its usual value by no more than this, in grey levels of 255. */
const STILL = 5;
const MOST_POINTS = 4000;
const LEAST_POINTS = 150;
/** A point keeps its level when it is off by no more than this, beside what the whole room got brighter or darker. */
const SAME_LEVEL = 8;
const MOST_SHIFT = 25;

/** The mean of a few pictures: what moves is smeared, and what stands still stays. */
export function usualOf(pictures: readonly Picture[]): Picture {
    const used = someOf(pictures);
    const sums = new Float32Array(SIZE.width * SIZE.height);

    for (const picture of used) {
        for (const [index, value] of picture.entries()) {
            sums[index] += value;
        }
    }

    return Uint8Array.from(sums, (sum) => Math.round(sum / Math.max(1, used.length)));
}

export function roomOf(box: Box, pictures: readonly Picture[]): Room | null {
    const used = someOf(pictures);

    if (used.length < 3) {
        return null;
    }

    const { left, top, right, bottom } = sidesOf(box);
    // Half a point of blur on the edge itself belongs to the game.
    const rim = 2;
    const points: number[] = [];
    const values: number[] = [];
    let all = 0;

    for (let y = top + rim; y < bottom - rim; y++) {
        for (let x = left + rim; x < right - rim; x++) {
            const point = y * SIZE.width + x;
            let sum = 0;

            for (const picture of used) {
                sum += picture[point];
            }

            const mean = sum / used.length;
            let off = 0;

            for (const picture of used) {
                off += Math.abs(picture[point] - mean);
            }

            all++;

            if (off / used.length <= STILL) {
                points.push(point);
                values.push(mean);
            }
        }
    }

    if (points.length < LEAST_POINTS) {
        return null;
    }

    const every = Math.max(1, Math.ceil(points.length / MOST_POINTS));
    const kept = points.flatMap((_, index) => (index % every === 0 ? [index] : []));
    return {
        points: Uint32Array.from(kept, (index) => points[index]),
        values: Float32Array.from(kept, (index) => values[index]),
        still: points.length / Math.max(1, all),
    };
}

/**
 * 0..1: how many of the points of the room keep their level in a picture. A person who leans over covers a part of
 * them, and a correlation of all points then fails (0.2 in real clips with the window there). Measured on seven clips:
 * with the window there 0.75 and more in 98 of 100 pictures, somewhere else 0.44 at most, and with the window moved by
 * 1% of the width about 0.5.
 */
export function likeness({ points, values }: Room, picture: Picture): number {
    const count = points.length;
    const counts = new Uint32Array(512);

    for (let index = 0; index < count; index++) {
        counts[Math.round(picture[points[index]] - values[index]) + 256]++;
    }

    let seen = 0;
    const middle = counts.findIndex((value) => {
        seen += value;
        return seen * 2 >= count;
    });
    const shift = Math.max(-MOST_SHIFT, Math.min(MOST_SHIFT, middle - 256));
    let same = 0;

    for (let off = shift - SAME_LEVEL; off <= shift + SAME_LEVEL; off++) {
        same += counts[off + 256];
    }

    return same / count;
}
