import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { type PowerSignalName, readPowerSignals } from "./signals";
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

function isSnapshot(value: unknown): value is PowerSnapshot {
    return (
        typeof value === "object" &&
        value !== null &&
        "at" in value &&
        typeof value.at === "number" &&
        "signals" in value &&
        typeof value.signals === "object" &&
        value.signals !== null
    );
}

/**
 * One reading for many processes: the first reads the Mac (about 60 ms), the others take its file for `maxAgeMs`. With
 * `keep: false` the file is read and not written, for a command that only shows.
 */
export async function readSharedSnapshot(
    signals: readonly PowerSignalName[],
    { path, maxAgeMs, keep = true }: { path: string; maxAgeMs: number; keep?: boolean }
): Promise<PowerSnapshot> {
    const at = Date.now();

    if (signals.length === 0) {
        return emptySnapshot(at);
    }

    try {
        const before: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });

        if (isSnapshot(before) && at >= before.at && at - before.at < maxAgeMs) {
            const known = new Set(Object.keys(before.signals));

            if (signals.every((name) => known.has(name))) {
                return before;
            }
        }
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error, path }, "power: the last shared reading could not be used");
        }
    }

    const snapshot = await readPowerSignals(signals);

    if (keep) {
        mkdirSync(dirname(path), { recursive: true });
        atomicWriteFileSync(path, SafeJSON.stringify(snapshot));
    }

    return snapshot;
}
