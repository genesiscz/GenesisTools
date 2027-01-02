/**
 * The way of a picture that holds one point in its middle. All of the movie is known, so it looks forward and backward
 * and has no lag. The trembling of a detector is filtered, a real movement is followed at once.
 */

export interface PathPoint {
    atSec: number;
    x: number;
    y: number;
}

/** Between two sights this far apart the point is walked evenly; longer ones wait at the last place. */
const WALK_SEC = 1.2;
/** After a long wait the camera is on the new place this long before it is seen there. */
const ARRIVE_SEC = 0.7;
const STEP_SEC = 0.2;
/** The window in which a movement is told from trembling. */
const LOOK_SEC = 0.6;
/** The width of the smoothing for a point that trembles, and for one that moves. */
const SIGMA_SEC = { calm: 0.6, moving: 0.12 };
/** As shares of the picture that shows: under the first it is trembling, over the second it is a movement. */
const TREMBLE = { still: 0.025, moves: 0.1 };
/** The camera does not answer a change below this share of the picture. */
const SLACK = 0.012;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const mix = (from: number, to: number, share: number) => from + (to - from) * share;

function between(a: PathPoint, b: PathPoint, atSec: number): PathPoint {
    const share = b.atSec > a.atSec ? clamp((atSec - a.atSec) / (b.atSec - a.atSec), 0, 1) : 1;
    return { atSec, x: mix(a.x, b.x, share), y: mix(a.y, b.y, share) };
}

/** The sights on an even clock, with the holes closed. */
function evenly(sights: readonly PathPoint[]): PathPoint[] {
    const [first] = sights;
    const last = sights[sights.length - 1];
    const count = Math.max(1, Math.round((last.atSec - first.atSec) / STEP_SEC) + 1);
    let next = 0;

    return Array.from({ length: count }, (_, index) => {
        const atSec = index === count - 1 ? last.atSec : first.atSec + index * STEP_SEC;

        while (next < sights.length - 1 && sights[next].atSec < atSec - 1e-6) {
            next++;
        }

        const after = sights[next];
        const before = sights[Math.max(0, after.atSec > atSec + 1e-6 ? next - 1 : next)];

        if (after.atSec - before.atSec <= WALK_SEC) {
            return between(before, after, atSec);
        }

        // It left: the camera waits where it went out, and glides over when it is about to come back.
        const leaves = after.atSec - ARRIVE_SEC;
        const share = clamp((atSec - leaves) / ARRIVE_SEC, 0, 1);
        const eased = share * share * (3 - 2 * share);
        return { atSec, x: mix(before.x, after.x, eased), y: mix(before.y, after.y, eased) };
    });
}

function smoothed(values: readonly number[], view: number): number[] {
    const window = Math.round(LOOK_SEC / STEP_SEC);
    const despiked = values.map((_, index) => median(values.slice(Math.max(0, index - 1), index + 2)));
    // A ramp stays a ramp at the ends: the values beyond them go on in the same direction.
    const at = (index: number) => {
        const lastIndex = despiked.length - 1;

        if (index < 0) {
            return 2 * despiked[0] - despiked[Math.min(lastIndex, -index)];
        }

        return index > lastIndex
            ? 2 * despiked[lastIndex] - despiked[Math.max(0, 2 * lastIndex - index)]
            : despiked[index];
    };
    const sigmas = despiked.map((_, index) => {
        const near = despiked.slice(Math.max(0, index - window), index + window + 1);
        const range = (Math.max(...near) - Math.min(...near)) / view;
        const moves = clamp((range - TREMBLE.still) / (TREMBLE.moves - TREMBLE.still), 0, 1);
        return mix(SIGMA_SEC.calm, SIGMA_SEC.moving, moves);
    });

    return despiked.map((_, index) => {
        const sigma =
            sigmas.slice(Math.max(0, index - 1), index + 2).reduce((a, b) => a + b, 0) /
            Math.min(sigmas.length, index + 2, sigmas.length - index + 1, 3) /
            STEP_SEC;
        const reach = Math.ceil(2.5 * sigma);
        let sum = 0;
        let weights = 0;

        for (let offset = -reach; offset <= reach; offset++) {
            const weight = Math.exp(-(offset * offset) / (2 * sigma * sigma));
            sum += weight * at(index + offset);
            weights += weight;
        }

        return sum / weights;
    });
}

/** A value that answers only a change larger than the slack, read from both ends so that it has no lag. */
function steadied(values: readonly number[], slack: number): number[] {
    const pass = (list: readonly number[]) => {
        let held = list[0];
        return list.map((value) => {
            held = clamp(held, value - slack, value + slack);
            return held;
        });
    };
    const forward = pass(values);
    const backward = pass([...values].reverse()).reverse();
    return values.map((_, index) => (forward[index] + backward[index]) / 2);
}

/** The way of the camera over the sights of one shot. `view` is the width of the picture that shows, in their unit. */
export function followPath(sights: readonly PathPoint[], view: number): PathPoint[] {
    if (sights.length < 2) {
        return sights.map((sight) => ({ ...sight }));
    }

    const grid = evenly(sights);
    const axis = (side: "x" | "y") =>
        steadied(
            smoothed(
                grid.map((point) => point[side]),
                view
            ),
            SLACK * view
        );
    const x = axis("x");
    const y = axis("y");
    return grid.map((point, index) => ({ atSec: point.atSec, x: x[index], y: y[index] }));
}

/** Leaves out the points that the straight way between the others passes within `tolerance`. */
export function thinPath(points: readonly PathPoint[], tolerance: number): PathPoint[] {
    if (points.length < 3) {
        return [...points];
    }

    const keep = new Set([0, points.length - 1]);
    const todo: Array<[number, number]> = [[0, points.length - 1]];

    for (let pair = todo.pop(); pair; pair = todo.pop()) {
        const [from, to] = pair;
        let worst = 0;
        let found = -1;

        for (let index = from + 1; index < to; index++) {
            const on = between(points[from], points[to], points[index].atSec);
            const off = Math.max(Math.abs(points[index].x - on.x), Math.abs(points[index].y - on.y));

            if (off > worst) {
                worst = off;
                found = index;
            }
        }

        if (worst > tolerance) {
            keep.add(found);
            todo.push([from, found], [found, to]);
        }
    }

    return points.filter((_, index) => keep.has(index));
}
