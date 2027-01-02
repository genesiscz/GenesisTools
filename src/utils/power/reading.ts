import type { PowerSignalName } from "./signals";
import type { PowerSignalReads, PowerSnapshot } from "./snapshot";

/** An empty reading: no signal was needed. */
export function emptySnapshot(at: number): PowerSnapshot {
    return { at, signals: {} };
}

/** A reading where every named signal failed with one reason (a read that timed out or threw as a whole). */
export function failedSnapshot(input: { names: Iterable<PowerSignalName>; at: number; reason: string }): PowerSnapshot {
    const signals: PowerSignalReads = {};
    for (const name of input.names) {
        signals[name] = { ok: false, reason: input.reason };
    }

    return { at: input.at, signals };
}

/** The reason when the reading holds signals and none of them was read; null when one was, or none was asked. */
export function wholeReadFailure(snapshot: PowerSnapshot): string | null {
    const reads = Object.values(snapshot.signals).filter((read) => read !== undefined);
    if (reads.length === 0 || reads.some((read) => read.ok)) {
        return null;
    }

    const failed = reads.find((read) => !read.ok);
    return failed && !failed.ok ? failed.reason : null;
}
