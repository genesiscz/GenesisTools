import type { Box } from "../facts";
import { sidesOf } from "./lines";
import { type Picture, type Pictures, SIZE } from "./pictures";
import { likeness } from "./presence";
import { THERE, type View } from "./views";

/** Which views show the streamer, and which ones somebody else: a guest, a donation that plays a video, a stream. */

const GRID = { across: 32, down: 18 };
/**
 * The same room in a window and in the whole picture: real clips give 0.69 and more, other people 0.55 at most. Two
 * pictures of a room that he fills and leaves differ more, and two rooms in the whole picture have nothing in common.
 */
const SAME_ROOM = { window: 0.62, full: 0.45 };

/** A small copy of a part of a picture, whatever its size. */
function smallCopy(picture: Picture, box: Box): Float32Array {
    const { left, top, right, bottom } = sidesOf(box);
    const copy = new Float32Array(GRID.across * GRID.down);
    const wide = (right - left) / GRID.across;
    const tall = (bottom - top) / GRID.down;

    for (let row = 0; row < GRID.down; row++) {
        for (let column = 0; column < GRID.across; column++) {
            let sum = 0;
            let count = 0;

            for (
                let y = Math.floor(top + row * tall);
                y < Math.max(top + (row + 1) * tall, top + row * tall + 1);
                y++
            ) {
                for (
                    let x = Math.floor(left + column * wide);
                    x < Math.max(left + (column + 1) * wide, left + column * wide + 1);
                    x++
                ) {
                    sum += picture[Math.min(SIZE.height - 1, y) * SIZE.width + Math.min(SIZE.width - 1, x)];
                    count++;
                }
            }

            copy[row * GRID.across + column] = sum / Math.max(1, count);
        }
    }

    return copy;
}

/** -1..1: how much two cameras look at the same room. A window often shows a little less of it than the whole picture. */
export function roomLikeness(a: View, b: View): number {
    const first = smallCopy(a.usual, a.box);
    const mean = (values: Float32Array) => values.reduce((sum, value) => sum + value, 0) / values.length;
    const compare = (second: Float32Array) => {
        const [meanA, meanB] = [mean(first), mean(second)];
        let both = 0;
        let ownA = 0;
        let ownB = 0;

        for (let index = 0; index < first.length; index++) {
            const x = first[index] - meanA;
            const y = second[index] - meanB;
            both += x * y;
            ownA += x * x;
            ownB += y * y;
        }

        return both / Math.sqrt(Math.max(1, ownA) * Math.max(1, ownB));
    };
    const { x, y, width, height } = b.box;
    const parts = [1, 0.9, 0.8].flatMap((size) =>
        [0, 0.5, 1].map((side) => ({
            x: x + (1 - size) * width * side,
            y: y + (1 - size) * height * 0.5,
            width: size * width,
            height: size * height,
        }))
    );
    return Math.max(...parts.map((part) => compare(smallCopy(b.usual, part))));
}

export const isOne = (a: View, b: View) =>
    a.kind === "full" && b.kind === "full"
        ? roomLikeness(a, b) >= SAME_ROOM.full
        : Math.max(roomLikeness(a, b), roomLikeness(b, a)) >= SAME_ROOM.window;

/** In which pictures each view shows. */
export const shownIn = (views: readonly View[], { list }: Pictures): boolean[][] =>
    views.map((view) => list.map((picture) => likeness(view.room, picture) >= THERE));

/** Whoever shows for this share of his time beside the streamer is somebody else. */
const BESIDE = 0.25;
/** Another room for less than this is a donation or a page, and no second camera. */
const LEAST = { seconds: 4, share: 0.08 };

/** How long before and after a visit the host is looked for, and how much of that time and of the visit he shows. */
const VISIT = { nearSec: 1.6, near: 0.5, during: 0.15, share: 0.7 };

/**
 * Whether a view comes and goes on another one, such as the video of a donation on the full camera: the other one shows
 * before it, while it is there, and after it.
 */
function isOn(visitor: readonly boolean[], host: readonly boolean[], stepSec: number): boolean {
    const near = Math.max(1, Math.round(VISIT.nearSec / stepSec));
    const share = (from: number, to: number) => {
        const part = host.slice(Math.max(0, from), Math.max(0, to));
        return part.length === 0 ? 0 : part.filter(Boolean).length / part.length;
    };
    const visits: Array<[from: number, to: number]> = [];

    for (const [index, is] of visitor.entries()) {
        const last = visits.at(-1);

        if (is && last && index - last[1] <= near) {
            last[1] = index + 1;
        } else if (is) {
            visits.push([index, index + 1]);
        }
    }

    const long = ([from, to]: [number, number]) => to - from;
    const all = visits.reduce((sum, visit) => sum + long(visit), 0);
    const hosted = visits.filter(
        ([from, to]) =>
            share(from - near, from) >= VISIT.near &&
            share(to, to + near) >= VISIT.near &&
            share(from, to) >= VISIT.during
    );
    return all > 0 && hosted.reduce((sum, visit) => sum + long(visit), 0) >= VISIT.share * all;
}

/**
 * The views that can be the camera of the streamer. He is in the clip longest, all his views together; a view of
 * another room is his too when it never shows beside him, such as a second camera of his.
 */
export function hisViews(views: readonly View[], pictures: Pictures): View[] {
    const shown = shownIn(views, pictures);
    const families: number[][] = [];

    for (const [index, view] of views.entries()) {
        const family = families.find((other) => other.some((member) => isOne(views[member], view)));

        if (family) {
            family.push(index);
        } else {
            families.push([index]);
        }
    }

    const together = (members: readonly number[]) =>
        pictures.list.map((_, picture) => members.some((member) => shown[member][picture]));
    const count = (flags: readonly boolean[]) => flags.filter(Boolean).length;
    // Of two that are there equally long the smaller one is the camera: it stands on what he watches.
    const worth = (members: readonly number[]) => {
        const area = Math.min(...members.map((member) => views[member].box.width * views[member].box.height));
        return count(together(members)) * (1 - 0.1 * area);
    };
    const total = pictures.list.length * pictures.stepSec;
    const flags = families.map(together);
    const isGuest = (index: number) =>
        flags.some((host, other) => other !== index && isOn(flags[index], host, pictures.stepSec));
    const alone = families.filter((_, index) => !isGuest(index));
    const his: number[] = [];

    for (const family of (alone.length > 0 ? alone : families).sort((a, b) => worth(b) - worth(a))) {
        const seen = together(his);
        const own = together(family);
        const beside = own.filter((is, picture) => is && seen[picture]).length;

        const isLong = count(own) * pictures.stepSec >= Math.max(LEAST.seconds, LEAST.share * total);

        if (his.length === 0 || (isLong && beside <= BESIDE * count(own))) {
            his.push(...family);
        }
    }

    return his.sort((a, b) => a - b).map((index) => views[index]);
}
