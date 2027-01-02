import { type Channel, indexesOf, type Span, timeAt } from "./channel";
import { type Length, openPartOf } from "./length";
import { type ErrorBar, errorOf } from "./reading";

/** Fewer distinct frames than this fit any curve. */
const LEAST_FRAMES = 8;
/** More rest than this, as a part of the height, is no free flight. */
const MOST_REST = 0.05;
/** A frame this many times the noise away from the curve is not in the flight any more. */
const OFF = 4;
/** A slow fall on a fast film shows no bend in the fewest frames, so longer starts are tried too. */
const SEEDS = [LEAST_FRAMES, 2 * LEAST_FRAMES, 4 * LEAST_FRAMES];
/** What rises and falls by about the same was thrown or jumped; the rest is one side of it. */
const BOTH_SIDES = 0.3;
/** How far "up" in the picture can lean from the real one when nobody measured it. */
const LEAN_DEG = 5;

interface Curve {
    /** Of height = top - pull / 2 * (t - topSec)^2, as the height at t = 0 of its own middle, the speed and the pull. */
    at(sec: number): number;
    pull: number;
    /** One standard error of the pull. */
    pullError: number;
    /** The root of the mean square of the rests. */
    rest: number;
}

interface Point {
    sec: number;
    height: number;
}

/** The parabola with the least squares over the real times. */
function curveOf(points: readonly Point[], noise: number): Curve {
    const middle = points.reduce((sum, { sec }) => sum + sec, 0) / points.length;
    const sums = [0, 0, 0, 0, 0];
    const right = [0, 0, 0];

    for (const { sec, height } of points) {
        const t = sec - middle;

        for (let power = 0; power < 5; power++) {
            sums[power] += t ** power;
        }

        for (let power = 0; power < 3; power++) {
            right[power] += height * t ** power;
        }
    }

    // The middle is the mean of the times, so the sum of the first powers is 0 and the matrix is small enough by hand.
    const [n, , s2, s3, s4] = sums;
    const whole = n * (s2 * s4 - s3 * s3) - s2 * s2 * s2;
    const c = (-s2 * s2 * right[0] - n * s3 * right[1] + n * s2 * right[2]) / whole;
    const b = (right[1] - c * s3) / s2;
    const a = (right[0] - c * s2) / n;
    const at = (sec: number) => a + b * (sec - middle) + c * (sec - middle) ** 2;
    const squares = points.reduce((sum, { sec, height }) => sum + (height - at(sec)) ** 2, 0);
    const spread = Math.max(noise, Math.sqrt(squares / Math.max(1, points.length - 3)));
    return {
        at,
        pull: -2 * c,
        pullError: 2 * spread * Math.sqrt((n * s2) / whole),
        rest: Math.sqrt(squares / points.length),
    };
}

/** The frames that were read and that are not a copy of the one before. */
function pointsOf({ clock, values }: Channel, span?: Span): Point[] {
    const { from, to } = span ? indexesOf(clock, span) : { from: 0, to: values.length };
    return Array.from({ length: to - from }, (_, i) => i + from).flatMap((i) =>
        Number.isNaN(values[i]) || (clock.kind === "frames" && clock.isRepeat[i] === 1)
            ? []
            : [{ sec: timeAt(clock, i), height: values[i] }]
    );
}

/**
 * The stretches in which nothing holds the thing: its height is one parabola that opens downwards. Somebody who bends
 * his knees starts like a thing that is dropped, so where something rises and falls, only that is a flight.
 */
export function flightsOf(height: Channel): Span[] {
    const points = pointsOf(height);
    const { noise } = height;
    const flights = SEEDS.flatMap((frames) => grownFrom(points, frames, noise))
        .map((flight) => ({ ...flight, ...sidesOf(points.slice(flight.from, flight.to), flight.curve) }))
        .filter(({ curve, rise, drop }) => curve.rest <= MOST_REST * Math.max(rise, drop))
        .sort((a, b) => b.to - b.from - (a.to - a.from));
    const kept: typeof flights = [];

    for (const flight of flights) {
        if (kept.every(({ from, to }) => flight.to <= from || flight.from >= to)) {
            kept.push(flight);
        }
    }

    const thrown = kept.filter(({ rise, drop }) => Math.min(rise, drop) > BOTH_SIDES * Math.max(rise, drop));
    return (thrown.length > 0 ? thrown : kept)
        .map(({ from, to, curve }) => trimmed(points.slice(from, to), curve, noise))
        .filter((flight) => pointsOf(height, flight).length >= LEAST_FRAMES)
        .sort((a, b) => a.fromSec - b.fromSec);
}

/** How far it goes up to its highest place, and down from there. */
function sidesOf(points: readonly Point[], curve: Curve): { rise: number; drop: number } {
    const heights = points.map(({ sec }) => curve.at(sec));
    const top = Math.max(...heights);
    return { rise: top - heights[0], drop: top - heights[heights.length - 1] };
}

interface Flight {
    from: number;
    to: number;
    curve: Curve;
}

/** Each short stretch of so many frames that is a clear parabola, made longer while the next frame lies on it. */
function grownFrom(points: readonly Point[], frames: number, noise: number): Flight[] {
    const flights: Flight[] = [];

    for (let start = 0; start + frames <= points.length; start++) {
        const before = flights.at(-1);

        // The same flight again: a start inside of it grows to the same ends.
        if (before && start + frames <= before.to) {
            continue;
        }

        let [from, to] = [start, start + frames];
        let curve = curveOf(points.slice(from, to), noise);

        if (curve.rest > 2 * noise || curve.pull < 4 * curve.pullError) {
            continue;
        }

        const holds = (index: number) =>
            index >= 0 &&
            index < points.length &&
            Math.abs(points[index].height - curve.at(points[index].sec)) <= OFF * noise;

        for (let grew = true; grew; ) {
            const [left, right] = [holds(from - 1), holds(to)];
            grew = left || right;
            from -= left ? 1 : 0;
            to += right ? 1 : 0;
            curve = grew ? curveOf(points.slice(from, to), noise) : curve;
        }

        flights.push({ from, to, curve });
    }

    return flights;
}

/** The first and the last moments look like flight and are the push and the landing: too little time passed to tell. */
function trimmed(points: readonly Point[], { pull }: Curve, noise: number): Span {
    const first = points[0].sec;
    const last = points[points.length - 1].sec;
    const unseen = Math.min(Math.sqrt((2 * OFF * noise) / pull), 0.15 * (last - first));
    return { fromSec: first + unseen, toSec: last - unseen + 1e-6 };
}

export interface Fall {
    /** In metres a second squared, downwards. */
    acceleration: number;
    error: ErrorBar;
    restMetres: number;
    /** From the ends of the flight to its highest place. */
    topMetres: number;
    frames: number;
}

/** The pull on a thing in free flight, with the parts of its error. */
export function fitFall(height: Channel, flight: Span, length: Length): Fall | { refused: string } {
    const points = pointsOf(height, flight);

    if (points.length < LEAST_FRAMES) {
        return { refused: `${points.length} distinct frames of the flight were read, ${LEAST_FRAMES} are needed` };
    }

    const { pull, pullError, rest, at } = curveOf(points, height.noise);
    const heights = points.map(({ sec }) => at(sec));
    const top = Math.max(...heights) - Math.min(...heights);

    if (rest > MOST_REST * top) {
        return { refused: `the path is off a free flight by ${Math.round((100 * rest) / top)}% of its height` };
    }

    return {
        acceleration: pull,
        error: errorOf([
            { from: "scale", size: pull * openPartOf(length) },
            { from: "fit", size: 2 * pullError * fewFrames(points.length) },
            { from: "lean of the camera", size: pull * (1 - Math.cos((LEAN_DEG * Math.PI) / 180)) },
        ]),
        restMetres: rest,
        topMetres: top,
        frames: points.length,
    };
}

/** Two standard errors hold 19 of 20 only with many frames; with 8 it takes 2.57 of them (the t distribution). */
const fewFrames = (frames: number): number => 1 + 1.45 / (frames - 3);

/** How much faster or slower the film would have to play for the pull of the Earth. */
export const speedForEarth = (acceleration: number): number => Math.sqrt(9.81 / acceleration);
