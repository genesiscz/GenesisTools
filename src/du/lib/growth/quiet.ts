/** When the background snapshot may run, and how much it may do. Pure, so every rule has a test. */

export interface QuietInput {
    /** Nobody at the Mac: the screen is locked or there was no input for a while. */
    away: boolean;
    /** The 5-minute load average divided by the number of cores. */
    loadPerCore: number;
    /** Null when there is no snapshot yet. */
    snapshotAgeMs: number | null;
    /** Null when no walk listed everything yet. */
    fullWalkAgeMs: number | null;
}

export type QuietDecision = { run: true; full: boolean; reason: string } | { run: false; reason: string };

const HOUR_MS = 3_600_000;
/** Above it the Mac has more work than cores, and a walk only makes that worse. */
export const MAX_LOAD_PER_CORE = 1;
/** While someone works at the Mac, a snapshot this fresh is enough. */
export const PRESENT_INTERVAL_MS = 6 * HOUR_MS;
/** After this long a snapshot is worth more than a perfect moment. */
export const OVERDUE_MS = 24 * HOUR_MS;
export const FULL_WALK_EVERY_MS = 7 * 24 * HOUR_MS;
/** Three weeks without one: the small drift of the state is then worth a walk at any time. */
export const FULL_WALK_OVERDUE_MS = 3 * FULL_WALK_EVERY_MS;

export function decideQuietRun(input: QuietInput): QuietDecision {
    const { away, loadPerCore, snapshotAgeMs, fullWalkAgeMs } = input;
    const overdue = snapshotAgeMs === null || snapshotAgeMs >= OVERDUE_MS;

    if (loadPerCore > MAX_LOAD_PER_CORE && !overdue) {
        return { run: false, reason: `the Mac is busy (load ${loadPerCore.toFixed(1)} per core)` };
    }

    // The first walk lists everything, minutes of disk work, so it waits for an empty chair too.
    if (fullWalkAgeMs === null) {
        return away && loadPerCore <= MAX_LOAD_PER_CORE
            ? { run: true, full: true, reason: "the first full walk" }
            : { run: false, reason: "the first full walk waits until nobody uses the Mac" };
    }

    if (away && loadPerCore <= MAX_LOAD_PER_CORE && fullWalkAgeMs >= FULL_WALK_EVERY_MS) {
        return { run: true, full: true, reason: "the weekly full walk" };
    }

    if (fullWalkAgeMs >= FULL_WALK_OVERDUE_MS) {
        return { run: true, full: true, reason: "no full walk for three weeks" };
    }

    if (!away && snapshotAgeMs !== null && snapshotAgeMs < PRESENT_INTERVAL_MS) {
        return { run: false, reason: "someone works at the Mac and the last snapshot is fresh" };
    }

    return { run: true, full: false, reason: overdue ? "the last snapshot is over a day old" : "a quiet moment" };
}
