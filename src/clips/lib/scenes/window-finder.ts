import type { Box } from "../facts";
import { boxOf, clearness, type Lines, linesOf, type Sides, sidesOf } from "./lines";
import { type Picture, type Pictures, SIZE } from "./pictures";

export interface Face {
    atSec: number;
    box: Box;
}

/** The weakest side a window may have, and what a side must have on average over a wrong line. */
export const WEAKEST_SIDE = 0.1;
const ORDINARY_SIDE = 0.15;
/** Most windows stand in a corner, and there a side has no line. It counts like a line that is a little clear. */
const CORNER_SIDE = 0.18;
/** A camera takes a small part of the picture. A larger box is a column of a page, and pays for its size. */
const USUAL_AREA = 0.1;
const AREA_COST = 1.2;
/** Cameras are about as wide as this against their height, so a box of another shape needs clearer sides. */
const USUAL_SHAPE = 1.65;
const SHAPE_COST = 0.3;
const LINES_PER_SIDE = 10;
/** Below this share of the picture stand portraits and icons of the game; a larger one is no window over a game. */
const AREA = { least: 0.012, most: 0.6 };
/** The face fills this share of the width of its window. */
const FACE = { least: 0.08, most: 0.85 };
const SHAPE = { least: 0.45, most: 3 };
const MOST_PICTURES = 40;

/** A few of many, evenly spread: more pictures than this make no line clearer. */
export function someOf<T>(list: readonly T[], most = MOST_PICTURES): T[] {
    const every = Math.max(1, Math.ceil(list.length / most));
    return list.filter((_, index) => index % every === 0);
}

const at = (values: number[], share: number) =>
    values.sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))];

/** The clearest lines of a range, none beside a stronger one, and the edge of the picture. */
function strongest(from: number, to: number, edge: number, strength: (at: number) => number): number[] {
    const kept: number[] = [];
    const sorted = Array.from({ length: Math.max(0, to - from) }, (_, index) => from + index)
        .map((place) => ({ place, value: strength(place) }))
        .sort((a, b) => b.value - a.value);

    for (const { place } of sorted) {
        if (!kept.some((other) => Math.abs(other - place) < 3)) {
            kept.push(place);
        }

        if (kept.length === LINES_PER_SIDE) {
            break;
        }
    }

    return [...kept, edge];
}

export interface FoundWindow {
    box: Box;
    /** 0..1: how clear its sides are. */
    sure: number;
}

/** An average side of this strength is as clear as it gets. */
const CLEAR_SIDE = 0.45;

/** The rectangle around a face that stays, whose sides are the clearest lines; a side may be the edge of the picture. */
export function windowAround(faces: readonly Face[], pictures: readonly Picture[]): FoundWindow | null {
    if (faces.length === 0 || pictures.length < 3) {
        return null;
    }

    const lines = linesOf(someOf(pictures));
    const { width, height } = SIZE;
    // The part that the face stays in for four fifths of the time; the window is around all of it.
    const left =
        at(
            faces.map(({ box }) => box.x),
            0.1
        ) * width;
    const right =
        at(
            faces.map(({ box }) => box.x + box.width),
            0.9
        ) * width;
    const top =
        at(
            faces.map(({ box }) => box.y),
            0.1
        ) * height;
    const bottom =
        at(
            faces.map(({ box }) => box.y + box.height),
            0.9
        ) * height;
    const faceWidth =
        at(
            faces.map(({ box }) => box.width),
            0.5
        ) * width;
    const reach = { x: (right - left) * 0.3, y: (bottom - top) * 0.3 };
    const rows = [Math.max(0, Math.floor(top - reach.y)), Math.min(height, Math.floor(bottom + reach.y))] as const;
    const columns = [Math.max(0, Math.floor(left - reach.x)), Math.min(width, Math.floor(right + reach.x))] as const;
    const upright = (x: number) => lines.vertical(x, ...rows);
    const level = (y: number) => lines.horizontal(y, ...columns);
    const lefts = strongest(1, Math.max(2, Math.floor(left)), 0, upright);
    const rights = strongest(Math.min(width - 1, Math.floor(right) + 1), width, width, upright);
    const tops = strongest(1, Math.max(2, Math.floor(top)), 0, level);
    const bottoms = strongest(Math.min(height - 1, Math.floor(bottom) + 1), height, height, level);
    let best: { score: number; sides: Sides; mean: number } | undefined;

    for (const l of lefts) {
        for (const r of rights) {
            for (const t of tops) {
                for (const b of bottoms) {
                    const sides = { left: l, top: t, right: r, bottom: b };
                    const rated = fits(sides, faceWidth) ? rate(lines, sides) : null;

                    if (rated && rated.score > (best?.score ?? 0)) {
                        best = { ...rated, sides };
                    }
                }
            }
        }
    }

    return best ? { box: boxOf(best.sides), sure: Math.min(1, Math.max(0, best.mean / CLEAR_SIDE)) } : null;
}

function fits({ left, top, right, bottom }: Sides, faceWidth: number): boolean {
    const wide = right - left;
    const tall = bottom - top;
    const area = (wide * tall) / (SIZE.width * SIZE.height);
    const face = faceWidth / wide;
    const shape = wide / tall;
    return (
        area > AREA.least &&
        area < AREA.most &&
        face > FACE.least &&
        face < FACE.most &&
        shape > SHAPE.least &&
        shape < SHAPE.most
    );
}

function rate(lines: Lines, sides: Sides): { score: number; mean: number } | null {
    const clear = clearness(lines, sides);

    if (clear.length === 0 || Math.min(...clear) < WEAKEST_SIDE) {
        return null;
    }

    const sum = clear.reduce((total, value) => total + value, 0);
    const wide = sides.right - sides.left;
    const tall = sides.bottom - sides.top;
    const area = (wide * tall) / (SIZE.width * SIZE.height);
    const score =
        sum -
        ORDINARY_SIDE * clear.length +
        CORNER_SIDE * (4 - clear.length) -
        AREA_COST * Math.max(0, area - USUAL_AREA) -
        SHAPE_COST * Math.abs(Math.log(wide / tall / USUAL_SHAPE));
    return { score, mean: sum / clear.length };
}

/** How clear the edges of a known window are in these pictures, 0..1; null when it does not stand there. */
export function clearnessOf(box: Box, pictures: readonly Picture[]): number | null {
    const rated = pictures.length < 3 ? null : rate(linesOf(someOf(pictures)), sidesOf(box));
    return rated ? Math.min(1, Math.max(0, rated.mean / CLEAR_SIDE)) : null;
}

/** The pictures in which the edges of a known window stand, in steps of two seconds, and how clear they are. */
export function clearSpans(box: Box, { list, stepSec }: Pictures): { pictures: Picture[]; sure: number } {
    const each = Math.max(3, Math.round(2 / stepSec));
    const seen: Picture[] = [];
    const means: number[] = [];

    for (let index = 0; index + 3 <= list.length; index += each) {
        const part = list.slice(index, index + each);
        const rated = rate(linesOf(someOf(part, 10)), sidesOf(box));

        if (rated) {
            seen.push(...part);
            means.push(rated.mean);
        }
    }

    const mean = means.reduce((sum, value) => sum + value, 0) / Math.max(1, means.length);
    return { pictures: seen, sure: Math.min(1, mean / CLEAR_SIDE) };
}

/** How far a hand misses a line, as a share of the picture. */
const HAND_REACH = 0.03;

/**
 * A box that a person drew, with each side on the clearest line near it, because no hand meets the line itself. Null
 * when no window stands there: the strongest line near a side of a busy game is still no edge.
 */
export function snapped(box: Box, pictures: readonly Picture[]): Box | null {
    if (pictures.length < 3) {
        return null;
    }

    const lines = linesOf(someOf(pictures));
    const { width, height } = SIZE;
    const near = (place: number, length: number, strength: (at: number) => number) => {
        const reach = Math.max(2, Math.floor(HAND_REACH * length));

        if (place <= reach) {
            return 0;
        }

        if (place >= length - reach) {
            return length;
        }

        const places = Array.from({ length: 2 * reach + 1 }, (_, index) => place - reach + index);
        return places.reduce((best, other) => (strength(other) > strength(best) ? other : best));
    };
    const x = [Math.round(box.x * width), Math.round((box.x + box.width) * width)] as const;
    const y = [Math.round(box.y * height), Math.round((box.y + box.height) * height)] as const;
    const sides = {
        left: near(x[0], width, (place) => lines.vertical(place, ...y)),
        right: near(x[1], width, (place) => lines.vertical(place, ...y)),
        top: near(y[0], height, (place) => lines.horizontal(place, ...x)),
        bottom: near(y[1], height, (place) => lines.horizontal(place, ...x)),
    };
    return rate(lines, sides) ? boxOf(sides) : null;
}
