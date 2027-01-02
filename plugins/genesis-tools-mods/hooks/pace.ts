// Timers that rest while nothing happens in the session. A session left open keeps its timers for days: one that nobody
// used on 2026-12-29 ran 3,080 `git status` that day, 27% of all sessions together.

import { type Host, settingsOf } from "./shared";

/** How often a resting timer still runs, for a commit or an edit made outside the session. */
export const RESTING_EVERY_MS = 30 * 60_000;

let lastActiveAt = Date.now();
/** The timers that skipped a run while they rested: they run as soon as something happens. */
const skipped = new Set<() => void>();

/** A tool call, a model request or a command of the session: the resting timers catch up at once. */
export function noteActive(now = Date.now()): void {
    lastActiveAt = now;

    if (skipped.size === 0) {
        return;
    }

    const due = [...skipped];
    skipped.clear();

    for (const run of due) {
        run();
    }
}

/** `host.every`, but every 30 minutes once the session did nothing for `mods.polls.idleMinutes` (0: never rests). */
export function everyWhileActive(host: Host, ms: number, fn: () => void, clock: () => number = Date.now): void {
    let ranAt = clock();
    const run = () => {
        ranAt = clock();
        skipped.delete(run);
        fn();
    };

    host.every(ms, () => {
        void settingsOf(host).then(({ polls }) => {
            const now = clock();
            const isResting = polls.idleMinutes > 0 && now - lastActiveAt >= polls.idleMinutes * 60_000;

            if (isResting && now - ranAt < RESTING_EVERY_MS) {
                skipped.add(run);
                return;
            }

            run();
        });
    });
}
