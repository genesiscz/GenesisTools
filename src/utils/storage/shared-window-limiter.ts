import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { abortableSleep, takeWindowPlace } from "../async";
import { SafeJSON } from "../json";
import { logger } from "../logger";
import { withFileLock } from "./file-lock";

/**
 * A window limit that every process on this Mac shares, for a limit that a site counts per address. The places stand in
 * `path` under a lock. When the file cannot be used, this process keeps the limit for itself alone.
 */
export function createSharedWindowLimiter({
    path,
    limit,
    windowMs,
    clock = { now: Date.now, sleep: abortableSleep },
}: {
    path: string;
    limit: number;
    windowMs: number;
    clock?: { now: () => number; sleep: (ms: number, signal?: AbortSignal) => Promise<void> };
}): (signal?: AbortSignal) => Promise<void> {
    const alone: number[] = [];

    const saved = (): number[] => {
        try {
            const value: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
            return Array.isArray(value) ? value.filter((time) => typeof time === "number") : [];
        } catch (error) {
            logger.debug({ error, path }, "No saved places of a shared limit yet");
            return [];
        }
    };

    const shared = async (signal?: AbortSignal): Promise<number> => {
        mkdirSync(dirname(path), { recursive: true });
        return withFileLock(
            `${path}.lock`,
            async () => {
                const taken = saved();
                const at = takeWindowPlace(taken, { now: clock.now(), limit, windowMs });
                writeFileSync(path, SafeJSON.stringify(taken));
                return at;
            },
            { timeoutMs: 10_000, signal }
        );
    };

    const reserve = async (signal?: AbortSignal): Promise<number> => {
        try {
            return await shared(signal);
        } catch (error) {
            signal?.throwIfAborted();
            logger.warn({ error, path }, "The shared limit cannot be used; this process keeps it alone");
            return takeWindowPlace(alone, { now: clock.now(), limit, windowMs });
        }
    };

    return async (signal) => {
        while (true) {
            const at = await reserve(signal);
            const wait = at - clock.now();

            if (wait > 0) {
                await clock.sleep(wait, signal);
            }

            // A caller that comes back after its place left the window (a busy process, a Mac that slept) no longer
            // holds it: somebody else may have it by now, so it takes a new one.
            if (clock.now() < at + windowMs) {
                return;
            }
        }
    };
}
