import type { Box, FactOf } from "./facts";
import { type Picture, SIZE } from "./scenes/pictures";

/** What stands still in the picture: overlays of the stream, a map of the game, and bars beside a narrow picture. */

const FRAME = SIZE.width * SIZE.height;
const MIN_FRAMES = 8;

/** An edge counts when two points beside each other differ by this much of 255, always in the same direction. */
export const EDGE = 30;
const STAYS = 0.6;
/** More still edges than this and the camera stands still: then the edges say nothing about overlays. */
const STILL_SCENE = 0.09;
/** Things over more of the picture than this are a game on pause or a page, and no overlays either. */
const MOST_COVERED = 0.25;
/** Points are put together in cells of this size; cells this close are one thing, such as two lines of text. */
const CELL = 5;
const REACH = 2;
const MIN_POINTS = 2;
const LEAST = { width: 0.03, height: 0.02 };
const MAX_THINGS = 24;

/** Bars are at least and at most this wide, as shares of the picture. */
const BAR = { least: 0.06, most: 0.36 };
/** The edge between bar and picture runs over the whole height, at the same distance on both sides. */
const BAR_EDGE = 8;
/** The share of points with fine detail: bars are black or blurred, and the picture between them is not. */
const SMOOTH = 0.3;
const ROUGH = 0.4;
const MIN_BAR_FRAMES = 3;
const MAX_HOLE = 2;

type Frame = Picture;

const at = (frame: Frame, x: number, y: number) => frame[y * SIZE.width + x];

function stillPoints(frames: readonly Frame[]): Uint8Array {
    const { width, height } = SIZE;
    const points = new Uint8Array(FRAME);

    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            let across = 0;
            let down = 0;

            for (const frame of frames) {
                const dx = at(frame, x + 1, y) - at(frame, x - 1, y);
                const dy = at(frame, x, y + 1) - at(frame, x, y - 1);

                if (Math.abs(dx) + Math.abs(dy) > EDGE) {
                    if (Math.abs(dx) > Math.abs(dy)) {
                        across += Math.sign(dx);
                    } else {
                        down += Math.sign(dy);
                    }
                }
            }

            if (Math.max(Math.abs(across), Math.abs(down)) >= STAYS * frames.length) {
                points[y * width + x] = 1;
            }
        }
    }

    return points;
}

interface Extent {
    left: number;
    top: number;
    right: number;
    bottom: number;
    points: number;
}

/** The boxes around everything whose edges stay where they are for most of the clip. */
export function stillThings(frames: readonly Frame[]): Box[] {
    if (frames.length < MIN_FRAMES) {
        return [];
    }

    const points = stillPoints(frames);

    if (points.reduce((sum, value) => sum + value, 0) > STILL_SCENE * FRAME) {
        return [];
    }

    const boxes = thingsAt(points)
        .map(({ box }) => box)
        .filter((box) => box.width >= LEAST.width && box.height >= LEAST.height)
        .slice(0, MAX_THINGS);
    return boxes.reduce((sum, box) => sum + box.width * box.height, 0) > MOST_COVERED ? [] : boxes;
}

/** Points that stand close together are one thing. The ones with the most points come first. */
export function thingsAt(points: Uint8Array): Array<{ box: Box; points: number }> {
    const columns = SIZE.width / CELL;
    const cells = new Map<number, Extent>();

    for (const [index, on] of points.entries()) {
        if (!on) {
            continue;
        }

        const x = index % SIZE.width;
        const y = Math.floor(index / SIZE.width);
        const key = Math.floor(y / CELL) * columns + Math.floor(x / CELL);
        cells.set(key, joined(cells.get(key), { left: x, top: y, right: x, bottom: y, points: 1 }));
    }

    const open = new Map([...cells].filter(([, cell]) => cell.points >= MIN_POINTS));
    const things: Extent[] = [];

    for (const start of [...open.keys()]) {
        const queue = [start];
        let thing: Extent | undefined;

        for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
            const cell = open.get(key);

            if (!cell) {
                continue;
            }

            open.delete(key);
            thing = joined(thing, cell);
            const column = key % columns;

            for (let down = -REACH; down <= REACH; down++) {
                for (let across = -REACH; across <= REACH; across++) {
                    if (column + across >= 0 && column + across < columns) {
                        queue.push(key + down * columns + across);
                    }
                }
            }
        }

        if (thing) {
            things.push(thing);
        }
    }

    return things
        .sort((a, b) => b.points - a.points)
        .map(({ left, top, right, bottom, points }) => ({
            points,
            box: {
                x: share(left - 1, SIZE.width),
                y: share(top - 1, SIZE.height),
                width: share(right - left + 3, SIZE.width),
                height: share(bottom - top + 3, SIZE.height),
            },
        }));
}

const joined = (a: Extent | undefined, b: Extent): Extent =>
    a
        ? {
              left: Math.min(a.left, b.left),
              top: Math.min(a.top, b.top),
              right: Math.max(a.right, b.right),
              bottom: Math.max(a.bottom, b.bottom),
              points: a.points + b.points,
          }
        : b;

const share = (value: number, of: number) => Math.round((Math.max(0, value) / of) * 10_000) / 10_000;

/** The step from one column to the next that at least half of the rows have. */
function stepAt(frame: Frame, x: number): number {
    const steps: number[] = [];

    for (let y = 4; y < SIZE.height - 4; y += 2) {
        steps.push(Math.abs(at(frame, x, y) - at(frame, x - 1, y)));
    }

    return steps.sort((a, b) => a - b)[steps.length >> 1];
}

function detail(frame: Frame, from: number, to: number): number {
    let fine = 0;
    let all = 0;

    for (let x = from; x < to; x++) {
        for (let y = 2; y < SIZE.height - 2; y++) {
            const here = at(frame, x, y);
            fine += Math.abs(at(frame, x + 1, y) - here) > 2 || Math.abs(at(frame, x, y + 1) - here) > 2 ? 1 : 0;
            all++;
        }
    }

    return fine / Math.max(1, all);
}

/** The first column of the picture when it stands between two equal bars, else null. */
export function barOf(frame: Frame): number | null {
    let edge = { x: 0, step: 0 };

    for (let x = Math.round(BAR.least * SIZE.width); x <= BAR.most * SIZE.width; x++) {
        const step = stepAt(frame, x);
        edge = step > edge.step ? { x, step } : edge;
    }

    const { x, step } = edge;
    const mirrored = Math.max(...[-1, 0, 1].map((off) => stepAt(frame, SIZE.width - x + off)));
    // Only the left bar is looked at: the webcam and a list of keys can stand on the right one.
    const isBar =
        step >= BAR_EDGE &&
        mirrored >= BAR_EDGE &&
        detail(frame, 2, x - 3) <= SMOOTH &&
        detail(frame, x + 2, x + 45) >= ROUGH;
    return isBar ? x : null;
}

/** The stretches in which the picture stands between bars. `frames`: one for each second. */
export function barSpans(frames: readonly Frame[], durationSec: number): FactOf<"bars">[] {
    const found = frames.map(barOf);
    const runs: Array<{ first: number; last: number; x: number; seen: number }> = [];

    for (const [index, x] of found.entries()) {
        const last = runs.at(-1);

        if (x === null) {
            continue;
        }

        if (last && Math.abs(last.x - x) <= 1 && index - last.last <= MAX_HOLE + 1) {
            last.last = index;
            last.seen++;
        } else {
            runs.push({ first: index, last: index, x, seen: 1 });
        }
    }

    return runs
        .filter((run) => run.seen >= MIN_BAR_FRAMES)
        .map(({ first, last, x }) => {
            const left = share(x + 1, SIZE.width);
            return {
                kind: "bars",
                fromSec: Math.max(0, first - 1),
                toSec: Math.min(durationSec, last + 1),
                box: { x: left, y: 0, width: Math.round((1 - 2 * left) * 10_000) / 10_000, height: 1 },
            };
        });
}
