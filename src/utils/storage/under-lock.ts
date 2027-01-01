import { PathLockBusyError, withRecoverablePathArbitrationSync } from "./file-lock";

const LOCK_WAIT_MS = 3_000;

/** A short change of one file: every process that writes it waits here. Never held over a call to a site or a model. */
export function underLock<T>(path: string, work: () => T): T {
    const until = Date.now() + LOCK_WAIT_MS;

    for (;;) {
        try {
            return withRecoverablePathArbitrationSync(path, work);
        } catch (error) {
            if (!(error instanceof PathLockBusyError) || Date.now() > until) {
                throw error;
            }

            // Every caller reads and writes without await, so the wait has to do the same. It ends after LOCK_WAIT_MS (3 s)
            // at the latest; four programs that wrote one file without a pause stood still for 56 ms at most (2026-12-28).
            // lint-rules-ignore: a short wait with an end, for a lock that a dead holder does not keep
            Bun.sleepSync(2 + Math.random() * 6);
        }
    }
}
