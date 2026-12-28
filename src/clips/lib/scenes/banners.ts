import { sharedArea } from "../crop";
import type { Box, FactOf } from "../facts";
import { EDGE, thingsAt } from "../still-frames";
import { type Pictures, SIZE, secondOf } from "./pictures";

/**
 * Pictures that come over the moving game and go away again. An overlay that stands all the time has the same edges in
 * the whole clip; the edges of a banner stand still only while it is there.
 */

const POINTS = SIZE.width * SIZE.height;
/** A banner is looked for in stretches of this length, a new one each second. */
const STRETCH_SEC = 3;
const STEP_SEC = 1;
/** An edge that keeps its direction in this share of a stretch stands still. A compressed video flickers a little. */
const STAYS = 0.85;
/** An edge that stands in this share of the clip belongs to the stream, like the room behind the streamer. */
const ALWAYS = 0.7;
/** Around a menu the game waits; around a banner it goes on: this share of the points changes by so much in a second. */
const GAME_MOVES = { share: 0.12, by: 10 };
/** The game puts its own things at the edge of the picture: a list of keys, a map, a pause menu. */
const EDGE_ROOM = 0.015;
const LEAST = { area: 0.03, side: 0.1, points: 0.05, sec: 4 };
const MOST_AREA = 0.45;
/** The same picture in two stretches: a part of its edges can come and go when it is animated. */
const SAME = 0.5;
const MAX_HOLE_SEC = 2;

/** 0 where there is no edge, else its direction. */
function edgesOf(frame: Uint8Array): Uint8Array {
    const { width, height } = SIZE;
    const edges = new Uint8Array(POINTS);

    for (let y = 1; y < height - 1; y++) {
        for (let index = y * width + 1; index < (y + 1) * width - 1; index++) {
            const dx = frame[index + 1] - frame[index - 1];
            const dy = frame[index + width] - frame[index - width];
            const across = Math.abs(dx);
            const down = Math.abs(dy);

            if (across + down > EDGE) {
                edges[index] = across > down ? (dx > 0 ? 1 : 2) : dy > 0 ? 3 : 4;
            }
        }
    }

    return edges;
}

/** The points whose edge keeps its direction through a stretch. */
function standing(edges: readonly Uint8Array[]): Uint8Array {
    const counts = new Uint16Array(POINTS * 5);

    for (const frame of edges) {
        for (let index = 0; index < POINTS; index++) {
            counts[index * 5 + frame[index]]++;
        }
    }

    const least = STAYS * edges.length;
    return Uint8Array.from({ length: POINTS }, (_, index) => {
        const at = index * 5;
        return Math.max(counts[at + 1], counts[at + 2], counts[at + 3], counts[at + 4]) >= least ? 1 : 0;
    });
}

const isIn = ({ x, y, width, height }: Box, index: number) => {
    const across = (index % SIZE.width) / SIZE.width;
    const down = Math.floor(index / SIZE.width) / SIZE.height;
    return across >= x && across <= x + width && down >= y && down <= y + height;
};

const isFloating = ({ x, y, width, height }: Box) =>
    x >= EDGE_ROOM && y >= EDGE_ROOM && x + width <= 1 - EDGE_ROOM && y + height <= 1 - EDGE_ROOM;

/** The share of the points outside these boxes that change from one second to the next. */
function movingOutside(frames: readonly Uint8Array[], each: number, isInside: (index: number) => boolean): number {
    let moved = 0;
    let all = 0;

    for (let at = each; at < frames.length; at += each) {
        for (let index = 0; index < POINTS; index += 3) {
            if (!isInside(index)) {
                moved += Math.abs(frames[at][index] - frames[at - each][index]) > GAME_MOVES.by ? 1 : 0;
                all++;
            }
        }
    }

    return moved / Math.max(1, all);
}

/** The largest thing that stands in this stretch and not in the whole clip. */
function bannerIn(points: Uint8Array): Box | null {
    const [thing] = thingsAt(points).filter(({ box, points: count }) => {
        const area = box.width * box.height;
        return (
            area >= LEAST.area &&
            area <= MOST_AREA &&
            isFloating(box) &&
            Math.min(box.width, box.height) >= LEAST.side &&
            count >= LEAST.points * area * POINTS
        );
    });

    return thing?.box ?? null;
}

const around = (a: Box, b: Box): Box => {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return {
        x,
        y,
        width: Math.max(a.x + a.width, b.x + b.width) - x,
        height: Math.max(a.y + a.height, b.y + b.height) - y,
    };
};

/** `cameras`: the windows of people. The room behind them stands still too. */
export function bannersIn(pictures: Pictures, cameras: readonly Box[]): FactOf<"banner">[] {
    const { list, stepSec } = pictures;
    const size = Math.round(STRETCH_SEC / stepSec);
    const step = Math.max(1, Math.round(STEP_SEC / stepSec));

    if (list.length < 3 * size) {
        return [];
    }

    const edges = list.map(edgesOf);
    const stretches = Array.from({ length: Math.floor((list.length - size) / step) + 1 }, (_, index) => ({
        fromSec: secondOf(pictures, index * step),
        toSec: secondOf(pictures, index * step + size),
        points: standing(edges.slice(index * step, index * step + size)),
        frames: list.slice(index * step, index * step + size),
    }));
    const often = new Uint16Array(POINTS);
    const isCamera = Uint8Array.from({ length: POINTS }, (_, index) =>
        cameras.some((box) => isIn(box, index)) ? 1 : 0
    );

    for (const { points } of stretches) {
        for (let index = 0; index < POINTS; index++) {
            often[index] += points[index];
        }
    }

    const found: Array<{ fromSec: number; toSec: number; box: Box }> = [];

    for (const { fromSec, toSec, points, frames } of stretches) {
        const box = bannerIn(
            points.map((on, index) => (isCamera[index] || often[index] > ALWAYS * stretches.length ? 0 : on))
        );
        const last = found.at(-1);

        if (!box) {
            continue;
        }

        const moves = movingOutside(frames, step, (index) => Boolean(isCamera[index]) || isIn(box, index));
        if (moves < GAME_MOVES.share) {
            continue;
        }

        if (last && fromSec - last.toSec <= MAX_HOLE_SEC && sharedArea(last.box, box) >= SAME) {
            last.toSec = toSec;
            last.box = around(last.box, box);
        } else {
            found.push({ fromSec, toSec, box });
        }
    }

    return found
        .filter(({ fromSec, toSec }) => toSec - fromSec >= LEAST.sec)
        .map((item) => ({ kind: "banner", ...item }));
}
