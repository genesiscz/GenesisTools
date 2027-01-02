import { percentile } from "../math";
import { seededRandom } from "./random";

export interface Range {
    low: number;
    high: number;
}

const Z = 1.96;
const SIDE = 0.025;

/** The range of a share that so many independent tries leave open (Wilson), 19 times of 20. */
export function wilson(share: number, tries: number): Range {
    const below = 1 + (Z * Z) / tries;
    const middle = (share + (Z * Z) / (2 * tries)) / below;
    const half = (Z * Math.sqrt((share * (1 - share)) / tries + (Z * Z) / (4 * tries * tries))) / below;
    return { low: Math.max(0, middle - half), high: Math.min(1, middle + half) };
}

/**
 * How often one of the first list stands above one of the second: 0.5 is chance and 1 parts them fully. A tie counts
 * half. Null without one of each.
 */
export function rankingOf(first: readonly number[], second: readonly number[]): number | null {
    if (first.length === 0 || second.length === 0) {
        return null;
    }

    const all = [...first.map((value) => ({ value, mine: 1 })), ...second.map((value) => ({ value, mine: 0 }))].sort(
        (a, b) => a.value - b.value
    );
    let ranks = 0;

    for (let from = 0; from < all.length; ) {
        let to = from;

        while (to < all.length && all[to].value === all[from].value) {
            to++;
        }

        // Equal values share the middle of their places.
        const place = (from + 1 + to) / 2;
        ranks += place * all.slice(from, to).reduce((sum, { mine }) => sum + mine, 0);
        from = to;
    }

    return (ranks - (first.length * (first.length + 1)) / 2) / (first.length * second.length);
}

export interface GroupRange<T> {
    /** What is drawn as a whole: the rows of one person are alike, so ten rows of one say less than one row of ten. */
    groupOf: (row: T) => string;
    /** Null when these rows give no value, such as a draw without one truth. */
    measure: (rows: readonly T[]) => number | null;
    draws?: number;
    seed?: number;
}

/**
 * The range of a value when whole groups are drawn again and again (bootstrap over groups), 19 times of 20. The same
 * rows give the same range. Null with fewer than two groups, or when most draws give no value.
 */
export function rangeOverGroups<T>(
    rows: readonly T[],
    { groupOf, measure, draws = 2000, seed = 1 }: GroupRange<T>
): Range | null {
    const groups = [...Map.groupBy(rows, groupOf).values()];

    if (groups.length < 2) {
        return null;
    }

    const random = seededRandom(seed);
    const values: number[] = [];

    for (let draw = 0; draw < draws; draw++) {
        const value = measure(groups.flatMap(() => groups[Math.floor(random() * groups.length)]));

        if (value !== null) {
            values.push(value);
        }
    }

    const low = percentile(values, SIDE);
    const high = percentile(values, 1 - SIDE);
    return values.length * 2 < draws || low === undefined || high === undefined ? null : { low, high };
}

/**
 * The range of a share of rows, never narrower than either reading of it: the draws know that the rows of one person
 * are alike, and Wilson knows that a share of 100% over few rows is not sure.
 */
export function rangeOfShare<T>(rows: readonly T[], options: GroupRange<T> & { share: number }): Range {
    const tries = wilson(options.share, rows.length);
    const groups = rangeOverGroups(rows, options);
    return groups ? { low: Math.min(tries.low, groups.low), high: Math.max(tries.high, groups.high) } : tries;
}
