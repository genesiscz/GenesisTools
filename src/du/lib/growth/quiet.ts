/** When the background snapshot may run, and how much it may do. Pure, so every rule has a test. */

import type { MachineLoad } from "@genesiscz/utils/system/load";

export interface QuietInput {
    /** Nobody at the Mac: the screen is locked or there was no input for a while. */
    away: boolean;
    /** The 5-minute load average divided by the number of cores. */
    loadPerCore: number;
    /** The oldest of the roots that have one; null when no root has a snapshot yet. */
    snapshotAgeMs: number | null;
    /** The oldest of the roots that have one; null when no walk listed everything yet. */
    fullWalkAgeMs: number | null;
    /** Some root was never listed whole, for example one that was just added. */
    unwalked: boolean;
}

export interface RootAges {
    snapshotAgeMs: number | null;
    fullWalkAgeMs: number | null;
}

/**
 * The roots are refreshed together, so the one that is furthest behind decides. A root without any walk does not count
 * into the ages: it only waits for its own first walk, and must not hold back the snapshots of the others.
 */
export function combinedAges(ages: readonly RootAges[]): RootAges & { unwalked: boolean } {
    const oldest = (values: Array<number | null>) => {
        const known = values.filter((age) => age !== null);
        return known.length > 0 ? Math.max(...known) : null;
    };

    return {
        snapshotAgeMs: oldest(ages.map((age) => age.snapshotAgeMs)),
        fullWalkAgeMs: oldest(ages.map((age) => age.fullWalkAgeMs)),
        unwalked: ages.some((age) => age.fullWalkAgeMs === null),
    };
}

export type QuietDecision = { run: true; full: boolean; reason: string } | { run: false; reason: string };

/** The mean of 5 minutes: a compile of one minute is no busy Mac. */
export function quietLoad({ five, cores }: MachineLoad): number {
    return five / cores;
}

const HOUR_MS = 3_600_000;
/** Above it the Mac has more work than cores, and a walk only makes that worse for the person in front of it. */
export const MAX_LOAD_PER_CORE = 1;
/** With nobody there, two walkers at background priority only wait behind the other work. A Mac on which agents work
 *  all night never gets below 1, so that limit left the weekly full walk to the day it is overdue, in front of the user. */
export const MAX_LOAD_PER_CORE_AWAY = 4;
/** While someone works at the Mac, a snapshot this fresh is enough. */
export const PRESENT_INTERVAL_MS = 6 * HOUR_MS;
/** After this long a snapshot is worth more than a perfect moment. */
export const OVERDUE_MS = 24 * HOUR_MS;
export const FULL_WALK_EVERY_MS = 7 * 24 * HOUR_MS;
/** Three weeks without one: the small drift of the state is then worth a walk at any time. */
export const FULL_WALK_OVERDUE_MS = 3 * FULL_WALK_EVERY_MS;

export interface RefreshCandidate<T> {
    root: T;
    /** Null when no walk listed everything yet. */
    fullWalkAgeMs: number | null;
    /** The walk state of the last incremental build is there. Without it a walk lists every folder. */
    hasState: boolean;
}

/**
 * Which roots a background run walks, and how. Only a run that may do full walks lists a root that has no state; any
 * other run leaves it for later, because that walk would be a full one in the middle of someone's work.
 */
export function planRefresh<T>(
    candidates: RefreshCandidate<T>[],
    decision: { full: boolean }
): { full: T[]; incremental: T[]; skipped: T[] } {
    const plan: { full: T[]; incremental: T[]; skipped: T[] } = { full: [], incremental: [], skipped: [] };

    for (const { root, fullWalkAgeMs, hasState } of candidates) {
        const due = (fullWalkAgeMs ?? Number.POSITIVE_INFINITY) >= FULL_WALK_EVERY_MS;

        if (decision.full && (due || !hasState)) {
            plan.full.push(root);
        } else if (hasState) {
            plan.incremental.push(root);
        } else {
            plan.skipped.push(root);
        }
    }

    return plan;
}

export function decideQuietRun(input: QuietInput): QuietDecision {
    const { away, loadPerCore, snapshotAgeMs, fullWalkAgeMs, unwalked } = input;
    const overdue = snapshotAgeMs === null || snapshotAgeMs >= OVERDUE_MS;
    const busy = loadPerCore > (away ? MAX_LOAD_PER_CORE_AWAY : MAX_LOAD_PER_CORE);

    if (busy && !overdue) {
        return { run: false, reason: `the Mac is busy (load ${loadPerCore.toFixed(1)} per core)` };
    }

    // The first walk lists everything, minutes of disk work, so it waits for an empty chair too.
    if (unwalked && away && !busy) {
        return { run: true, full: true, reason: "the first full walk" };
    }

    if (fullWalkAgeMs === null) {
        return { run: false, reason: "the first full walk waits until nobody uses the Mac" };
    }

    if (away && !busy && fullWalkAgeMs >= FULL_WALK_EVERY_MS) {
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
