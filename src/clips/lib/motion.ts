import { type Box, type FactOf, type FactsFile, factsOf } from "./facts";

/** Cells of a motion fact: two hexadecimal digits each, row by row from the top left, in grey levels of 255. */
function cellsIn(fact: FactOf<"motion">, box: Box): number[] {
    const rows = fact.cells.length / 2 / fact.columns;
    const cells: number[] = [];

    for (let row = 0; row < rows; row++) {
        for (let column = 0; column < fact.columns; column++) {
            const x = (column + 0.5) / fact.columns;
            const y = (row + 0.5) / rows;

            if (x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height) {
                const at = (row * fact.columns + column) * 2;
                cells.push(Number.parseInt(fact.cells.slice(at, at + 2), 16));
            }
        }
    }

    return cells;
}

const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

/** How much a part of the picture changes at each half second. Empty when the clip was scanned before this sensor. */
export function motionOver(facts: FactsFile, box: Box): Array<{ atSec: number; amount: number }> {
    return factsOf(facts, "motion").map((fact) => ({ atSec: fact.atSec, amount: mean(cellsIn(fact, box)) }));
}

export function motionIn(facts: FactsFile, box: Box, fromSec: number, toSec: number): number {
    return mean(
        motionOver(facts, box)
            .filter(({ atSec }) => atSec >= fromSec && atSec <= toSec)
            .map(({ amount }) => amount)
    );
}

/** How much the picture changes beside some windows, in grey levels of 255. Null when nothing was measured in the stretch. */
export function motionBeside(
    facts: FactsFile,
    { fromSec, toSec }: { fromSec: number; toSec: number },
    windows: readonly Box[]
): number | null {
    const now = factsOf(facts, "motion").filter(({ atSec }) => atSec >= fromSec && atSec <= toSec);

    if (now.length === 0) {
        return null;
    }

    // A cell under two windows is one hidden cell, not two.
    return mean(now.map((fact) => mean(cellsIn(fact, WHOLE).filter((_, index) => !isUnder(windows, fact, index)))));
}

/** Whether the centre of a cell lies in one of the windows. `index`: row by row over the whole picture. */
function isUnder(windows: readonly Box[], { columns, cells }: FactOf<"motion">, index: number): boolean {
    const x = ((index % columns) + 0.5) / columns;
    const y = (Math.floor(index / columns) + 0.5) / (cells.length / 2 / columns);
    return windows.some((box) => x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height);
}
/**
 * How much of all change in a stretch each column of the picture has, from the left, 1 in all. What stands in one of
 * the `windows` counts nowhere: a camera always moves. Empty when nothing was measured or nothing moves.
 */
export function movingColumns(
    facts: FactsFile,
    { fromSec, toSec }: { fromSec: number; toSec: number },
    windows: readonly Box[]
): number[] {
    const now = factsOf(facts, "motion").filter(({ atSec }) => atSec >= fromSec && atSec <= toSec);
    const columns = now[0]?.columns ?? 0;
    const sums = Array.from({ length: columns }, () => 0);

    for (const fact of now) {
        for (const [index, change] of cellsIn(fact, WHOLE).entries()) {
            sums[index % columns] += isUnder(windows, fact, index) ? 0 : change;
        }
    }

    const all = sums.reduce((sum, value) => sum + value, 0);
    return all > 0 ? sums.map((value) => value / all) : [];
}

const WHOLE: Box = { x: 0, y: 0, width: 1, height: 1 };

type Moving = ReadonlyArray<{ atSec: number; amount: number }>;
/** By the list of the facts and not by the file around it, which is copied on the way to an effect. */
const moving = new WeakMap<FactsFile["facts"], Moving>();

/**
 * The change of the middle cell: high only when most of the picture changes, so when the camera moves or a cut comes. An
 * effect asks for every hole of a clip, so it is worked out once (about 0.1 s of a change in a clip of 100 seconds).
 */
function cameraOver({ facts, ...file }: FactsFile): Moving {
    const known = moving.get(facts);

    if (known) {
        return known;
    }

    const all = factsOf({ ...file, facts }, "motion").map((fact) => ({
        atSec: fact.atSec,
        amount: median(cellsIn(fact, WHOLE)),
    }));
    moving.set(facts, all);
    return all;
}

/** Seconds that are compared, and how little of the movement may be left. Below `least` nothing moved before either. */
const STOPS = { beforeSec: 4, afterSec: 2, least: 6, left: 0.2 };

/** How much the whole picture moves in a stretch; null for a clip that was scanned before this sensor. */
export function movesBetween(facts: FactsFile, fromSec: number, toSec: number): number | null {
    const all = cameraOver(facts);
    return all.length > 0
        ? mean(all.flatMap(({ atSec, amount }) => (atSec >= fromSec && atSec <= toSec ? [amount] : [])))
        : null;
}

/** The seconds in which what he plays stands still from one moment to the next: death, a pause, a menu. */
export function gameStops(facts: FactsFile): number[] {
    const all = cameraOver(facts);
    const between = (fromSec: number, toSec: number) =>
        mean(all.flatMap(({ atSec, amount }) => (atSec >= fromSec && atSec < toSec ? [amount] : [])));
    const isStill = all.map(({ atSec }) => {
        const before = between(atSec - STOPS.beforeSec, atSec - 0.1);
        const isKnown = atSec >= STOPS.beforeSec / 2 && atSec + STOPS.afterSec <= facts.durationSec;
        return isKnown && before >= STOPS.least && between(atSec, atSec + STOPS.afterSec) <= before * STOPS.left;
    });
    return all.flatMap(({ atSec }, index) => (isStill[index] && !isStill[index - 1] ? [atSec] : []));
}

/** How much more than usual the whole picture moves in a stretch, 1 when the camera stands as it always does. */
export function shaking(facts: FactsFile, fromSec: number, toSec: number): number {
    const all = cameraOver(facts);
    const now = all.filter(({ atSec }) => atSec >= fromSec && atSec <= toSec);
    const level = (list: typeof all) => Math.max(0.5, mean(list.map(({ amount }) => amount)));
    return Math.max(1, level(now) / level(all));
}

/** A cut: this many times the usual change of the camera, and never less than this. */
const CUT = { times: 3, least: 6 };

/** The moments of another shot, to about a third of a second. In a hand-held clip that shakes all the time few are found. */
export function sceneCuts(facts: FactsFile): number[] {
    const all = cameraOver(facts);
    const least = Math.max(CUT.least, CUT.times * median(all.map(({ amount }) => amount)));
    return all.filter(({ amount }) => amount >= least).map(({ atSec }) => atSec);
}

export const median = (values: readonly number[]): number =>
    [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
