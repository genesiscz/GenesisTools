import { median } from "@genesiscz/utils/math";
import { type Clock, jitterOf } from "./channel";

/** Where a small patch of the picture was in each frame, in pixels from the top left. NaN: it was lost there. */
export interface Path {
    clock: Clock;
    x: Float64Array;
    y: Float64Array;
    /** Of one place, in pixels. */
    noise: number;
}

/** Turn and zoom (a, b) and shift (x, y) from the first frame to another one: x' = a x - b y + shift, y' = b x + a y + shift. */
interface Move {
    a: number;
    b: number;
    x: number;
    y: number;
}

export interface Camera {
    /** One for each frame; null where too few still points were seen. */
    moves: readonly (Move | null)[];
    /** How many of the points agreed with each other. */
    used: number;
    /** How far the still points lie from where the camera says, in pixels. */
    restPx: number;
    /** The middle of the still points in the first frame, and how far around it they lie: the root of the sum of squares. */
    middle: { x: number; y: number };
    reachPx: number;
}

const SMALLEST_PX = 0.02;
/** Two points give a turn and a zoom; the others say whether it is true. */
const LEAST_POINTS = 4;
const LEAST_FRAMES = 0.9;
/** A point this many times further off than the others does not stand still. */
const LIAR = 4;
/** Under this a difference between two shifts can come from a turn or a zoom of the camera. */
const MOVES_PX = 1;

interface Pair {
    from: { x: number; y: number };
    to: { x: number; y: number };
}

/** The turn, zoom and shift that carry the first places to the second ones with the least squares. */
function moveOf(pairs: readonly Pair[]): Move {
    const mean = (pick: (pair: Pair) => number) => pairs.reduce((sum, pair) => sum + pick(pair), 0) / pairs.length;
    const from = { x: mean((pair) => pair.from.x), y: mean((pair) => pair.from.y) };
    const to = { x: mean((pair) => pair.to.x), y: mean((pair) => pair.to.y) };
    let along = 0;
    let across = 0;
    let size = 0;

    for (const pair of pairs) {
        const [x, y] = [pair.from.x - from.x, pair.from.y - from.y];
        const [u, v] = [pair.to.x - to.x, pair.to.y - to.y];
        along += x * u + y * v;
        across += x * v - y * u;
        size += x * x + y * y;
    }

    const a = size > 0 ? along / size : 1;
    const b = size > 0 ? across / size : 0;
    return { a, b, x: to.x - a * from.x + b * from.y, y: to.y - b * from.x - a * from.y };
}

const carry = ({ a, b, x, y }: Move, place: Pair["from"]) => ({
    x: a * place.x - b * place.y + x,
    y: b * place.x + a * place.y + y,
});

function missBy(move: Move, { from, to }: Pair): number {
    const there = carry(move, from);
    return Math.hypot(there.x - to.x, there.y - to.y);
}

/**
 * Without the places that go another way than most of them in that frame: a thing that moves carries its points along, and a
 * point can jump to a place that looks the same. They would pull a fit by least squares so far that none of them looks
 * wrong. The median shift of a frame is not pulled by them.
 */
function withoutMovers(points: readonly Path[], frames: number): Path[] {
    const kept = points.map(({ x, y }) => ({
        x: new Float64Array(x.length).fill(Number.NaN),
        y: new Float64Array(y.length).fill(Number.NaN),
        seen: 0,
        agrees: 0,
    }));

    for (let i = 0; i < frames; i++) {
        const seen = points.flatMap(({ x, y }, index) =>
            Number.isNaN(x[i] + y[i]) ? [] : [{ index, x: x[i] - x[0], y: y[i] - y[0] }]
        );
        const shift = { x: median(seen.map(({ x }) => x)) ?? 0, y: median(seen.map(({ y }) => y)) ?? 0 };
        const off = seen.map(({ x, y }) => Math.hypot(x - shift.x, y - shift.y));
        const most = LIAR * Math.max(MOVES_PX, median([...off]) ?? 0);

        for (const [at, { index }] of seen.entries()) {
            const point = kept[index];
            point.seen++;

            if (off[at] <= most) {
                point.agrees++;
                point.x[i] = points[index].x[i];
                point.y[i] = points[index].y[i];
            }
        }
    }

    return points.flatMap((point, index) => {
        const { x, y, seen, agrees } = kept[index];
        return agrees > seen / 2 ? [{ ...point, x, y }] : [];
    });
}

/** How the camera moved, from points that stand still. One that does not stand still is found and left out. */
export function cameraMotion(still: readonly Path[]): Camera | { lost: string } {
    if (still.length === 0) {
        return { lost: "no still point of the background was followed" };
    }

    const frames = Math.min(...still.map(({ x }) => x.length));
    let points = withoutMovers(
        still.filter(({ x, y }) => !Number.isNaN(x[0] + y[0])),
        frames
    );

    const look = () => {
        const misses = points.map((): number[] => []);
        const moves = Array.from({ length: frames }, (_, i): Move | null => {
            const seen = points.flatMap(({ x, y }, index) =>
                Number.isNaN(x[i] + y[i]) ? [] : [{ index, from: { x: x[0], y: y[0] }, to: { x: x[i], y: y[i] } }]
            );

            if (seen.length < LEAST_POINTS) {
                return null;
            }

            const move = moveOf(seen);

            for (const pair of seen) {
                misses[pair.index].push(missBy(move, pair));
            }

            return move;
        });
        return { moves, misses: misses.map((list) => median(list) ?? 0) };
    };

    let { moves, misses } = look();

    // The worst one goes first and the others are asked again, because one liar pulls all of them.
    while (points.length > LEAST_POINTS) {
        const worst = Math.max(...misses);
        const usual = Math.max(SMALLEST_PX, median(misses) ?? 0);

        if (worst <= LIAR * usual) {
            break;
        }

        points = points.filter((_, index) => misses[index] !== worst);
        ({ moves, misses } = look());
    }

    const seen = moves.filter((move) => move !== null).length;

    if (points.length < LEAST_POINTS || seen < LEAST_FRAMES * moves.length) {
        return { lost: `the still points were seen in ${seen} of ${moves.length} frames` };
    }

    const mean = (pick: (point: Path) => number) => points.reduce((sum, point) => sum + pick(point), 0) / points.length;
    const middle = { x: mean(({ x }) => x[0]), y: mean(({ y }) => y[0]) };
    const reachPx = Math.hypot(...points.flatMap(({ x, y }) => [x[0] - middle.x, y[0] - middle.y]));
    return { moves, used: points.length, restPx: median(misses) ?? 0, middle, reachPx };
}

/** The path as a camera that never moved would have seen it, in the picture of the first frame. */
export function steady(thing: Path, { moves, restPx, used, middle, reachPx }: Camera): Path {
    const x = new Float64Array(thing.x.length).fill(Number.NaN);
    const y = new Float64Array(thing.y.length).fill(Number.NaN);

    for (const [i, move] of moves.entries()) {
        if (!move || i >= x.length) {
            continue;
        }

        const size = move.a * move.a + move.b * move.b;
        const [u, v] = [thing.x[i] - move.x, thing.y[i] - move.y];
        x[i] = (move.a * u + move.b * v) / size;
        y[i] = (move.a * v - move.b * u) / size;
    }

    // A turn and a zoom are known less well the further the thing is from the still points.
    const first = x.findIndex((value) => !Number.isNaN(value));
    const away = first < 0 ? 0 : Math.hypot(x[first] - middle.x, y[first] - middle.y);
    const camera = restPx * Math.hypot(1 / Math.sqrt(used), away / reachPx);
    return { clock: thing.clock, x, y, noise: Math.hypot(thing.noise, camera) };
}

/**
 * What the follower is off by while a thing moves, measured on drawn balls with a known path (set "falls" of the proof): 0.04
 * to 0.2 pixels. A thing that rests trembles by less, and that says nothing about its flight.
 */
const MOVING_PX = 0.1;

/** The jitter of a followed place, from its own path. */
export const placeNoise = (x: ArrayLike<number>, y: ArrayLike<number>): number =>
    Math.max(MOVING_PX, jitterOf(x, SMALLEST_PX), jitterOf(y, SMALLEST_PX));
