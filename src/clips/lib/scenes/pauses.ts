import type { Box } from "../facts";
import { sidesOf } from "./lines";
import { type Picture, SIZE } from "./pictures";

/**
 * A game on pause. A pause that is missed costs a detail, and a wrong one covers the game while something happens. So
 * it needs proof twice: nothing in the picture moves, and it is black or blurred as behind a menu. Few edges alone
 * prove nothing: green water, a dark film and a bright sky have as few as a menu.
 */

/** Where a game shows what happens. Its menus and maps stand beside it. */
const MIDDLE: Box = { x: 0.3, y: 0.12, width: 0.42, height: 0.76 };
/**
 * An empty picture while a game loads: dark, and nearly all of its points have one value (0.99 in real ones). A street
 * at night is as dark, but only 0.4 to 0.65 of it is one value.
 */
const EMPTY = { value: 60, apart: 1, share: 0.98 };
/**
 * Behind a menu no edge is sharp: the largest steps between neighbours are 7 to 8 there, and 12 to 14 in a dark film
 * and in water. A picture with little contrast has no large steps either, so there has to be something to blur.
 */
const BLURRED = { step: 10, share: 0.002, spread: 10 };
/** A point that differs by this much has changed, and so many of them are a movement. A pointer is smaller. */
const CHANGED = { by: 5, share: 0.01 };

/** The points in the middle that the camera leaves free. */
function pointsBeside(camera: Box): number[] {
    const { left, top, right, bottom } = sidesOf(MIDDLE);
    const window = sidesOf(camera);
    const points: number[] = [];

    for (let y = top; y < bottom; y++) {
        for (let x = left; x < right; x++) {
            const isCamera = x >= window.left && x < window.right && y >= window.top && y < window.bottom;

            if (!isCamera) {
                points.push(y * SIZE.width + x);
            }
        }
    }

    return points;
}

function shareOf(points: readonly number[], test: (point: number) => boolean): number {
    let count = 0;

    for (const point of points) {
        count += test(point) ? 1 : 0;
    }

    return count / Math.max(1, points.length);
}

/** The value in the middle of all points, counted and not sorted, because this runs for every picture of a clip. */
function usualValue(picture: Picture, points: readonly number[]): number {
    const counts = new Uint32Array(256);

    for (const point of points) {
        counts[picture[point]]++;
    }

    let seen = 0;
    return counts.findIndex((count) => {
        seen += count;
        return seen * 2 >= points.length;
    });
}

/** Empty, or blurred: what a picture shows while its game does not go on. */
function hasSign(picture: Picture, points: readonly number[]): boolean {
    const usual = usualValue(picture, points);
    const same = shareOf(points, (point) => Math.abs(picture[point] - usual) <= EMPTY.apart);

    if (usual <= EMPTY.value && same >= EMPTY.share) {
        return true;
    }

    const mean = points.reduce((sum, point) => sum + picture[point], 0) / Math.max(1, points.length);
    const square = points.reduce((sum, point) => sum + (picture[point] - mean) ** 2, 0) / Math.max(1, points.length);
    const spread = Math.sqrt(square);

    const sharp = shareOf(points, (point) => {
        const [aside, below] = [picture[point + 1], picture[point + SIZE.width]];
        return Math.max(Math.abs(aside - picture[point]), Math.abs(below - picture[point])) > BLURRED.step;
    });
    return spread >= BLURRED.spread && sharp <= BLURRED.share;
}

const isStill = (picture: Picture, first: Picture, points: readonly number[]) =>
    shareOf(points, (point) => Math.abs(picture[point] - first[point]) >= CHANGED.by) < CHANGED.share;

/** So long nothing may move before it counts. */
const STILL_SEC = 1.5;

/** For each picture of a stretch, whether it is proven that the game does not go on. */
export function pauseFlags(pictures: readonly Picture[], camera: Box, stepSec: number): boolean[] {
    const points = pointsBeside(camera);
    const signs = pictures.map((picture) => hasSign(picture, points));
    const flags = pictures.map(() => false);
    let from = 0;

    while (from < pictures.length) {
        let to = from;

        // Always against the first one: a slow zoom changes little from one picture to the next.
        while (to < pictures.length && signs[to] && isStill(pictures[to], pictures[from], points)) {
            to++;
        }

        if ((to - from) * stepSec >= STILL_SEC) {
            flags.fill(true, from, to);
        }

        from = Math.max(to, from + 1);
    }

    return flags;
}

/** The first frame of a pause. The last frame lies in it, and from the found one on nothing moves. */
export function pauseStart(frames: readonly Picture[], camera: Box): number {
    const points = pointsBeside(camera);
    return frames.findLastIndex((frame) => !isPaused(frame, frames[frames.length - 1], points)) + 1;
}

/** The first frame after a pause: the first one that moves. The first frame lies in the pause. */
export function pauseEnd(frames: readonly Picture[], camera: Box): number {
    const points = pointsBeside(camera);
    const at = frames.findIndex((frame) => !isPaused(frame, frames[0], points));
    return at < 0 ? frames.length : at;
}

const isPaused = (frame: Picture, known: Picture, points: readonly number[]) =>
    hasSign(frame, points) && isStill(frame, known, points);

/** A pause shorter than this is no reason for another layout, and no layout stays for less than a game of this length. */
const LEAST_PAUSE_SEC = 3;
const LEAST_GAME_SEC = 2;

/** A stretch in parts: with the game, and with nothing to see. */
export interface Part {
    fromSec: number;
    toSec: number;
    paused: boolean;
}

const lengthOf = (part: Part) => part.toSec - part.fromSec;

/** Where the game stands still. `flags`: for each picture of the stretch, whether that is proven. */
export function partsWithPauses(
    { fromSec, toSec }: { fromSec: number; toSec: number },
    flags: readonly boolean[],
    stepSec: number
): Part[] {
    const secondAt = (index: number) => Math.min(toSec, fromSec + index * stepSec);
    let parts = joined(
        flags.map((paused, index) => ({ fromSec: secondAt(index), toSec: secondAt(index + 1), paused }))
    ).map((part) => ({ ...part, paused: part.paused && lengthOf(part) >= LEAST_PAUSE_SEC }));
    parts = joined(parts);

    // A short game never goes to the pause beside it. The shorter pause goes to the game.
    for (;;) {
        const short = parts.findIndex((part) => !part.paused && lengthOf(part) < LEAST_GAME_SEC);
        const beside = [parts[short - 1], parts[short + 1]].filter((part) => part !== undefined);

        if (short < 0 || beside.length === 0) {
            break;
        }

        const given = beside.reduce((a, b) => (lengthOf(b) < lengthOf(a) ? b : a));
        parts = joined(parts.map((part) => (part === given ? { ...part, paused: false } : part)));
    }

    const whole = parts.length > 0 ? parts : [{ fromSec, toSec, paused: false }];
    whole[0].fromSec = fromSec;
    whole[whole.length - 1].toSec = toSec;
    return whole;
}

function joined(parts: readonly Part[]): Part[] {
    const list: Part[] = [];

    for (const part of parts) {
        const last = list.at(-1);

        if (last?.paused === part.paused) {
            last.toSec = part.toSec;
        } else {
            list.push({ ...part });
        }
    }

    return list;
}
