/**
 * The door of the tracker as the connector calls it: one tool with its arguments, answered as JSON. Each way to the
 * tracker (an MCP server of the registry, the tracker's own HTTP API) opens such a door, so a pass reads and writes
 * the same way through either. The pacing of a rate limit is here too, because every way needs it.
 */
import { retry } from "@genesiscz/utils/async";
import type { ZodType } from "zod";

/** The tools the connector calls; `kind` in the arguments names a task or a task link. */
export const TRACKER_TOOLS = ["get", "list", "create", "update", "delete", "label_task"] as const;
export type TrackerTool = (typeof TRACKER_TOOLS)[number];

/**
 * One call: the tool, its arguments, and what the call is for (the start of its error). The answer is the tool's
 * JSON. A refusal is thrown with the tracker's own text.
 */
export type TrackerCall = (
    tool: TrackerTool,
    args: Record<string, unknown>,
    what: string
) => Promise<Record<string, unknown>>;

export interface DoorOptions {
    pacing?: PacingOptions;
    /** A diagnostic opens the door: it writes no cache and mints no credential on the way in. */
    readOnly?: boolean;
    /** The longest one call may take. */
    timeoutMs: number;
    /** The project whose connector opens the door, so a refusal names it in the command it prints. */
    project?: string;
}

/** One way to the tracker. `S` is the part of the connector's settings that belongs to it. */
export interface TrackerTransport<S> {
    readonly settings: ZodType<S>;
    /** Where the calls go, for the connector's status line. */
    describe(settings: S): string;
    /** Opens the door for one pass, runs the pass and closes the door. */
    open<T>(settings: S, options: DoorOptions, pass: (call: TrackerCall) => Promise<T>): Promise<T>;
}

const RATE_LIMITED = /rate_limited|rate limit exceeded|too many requests/i;
const RETRY_AFTER = /retry[-_ ]?after\D{0,4}(\d+(?:\.\d+)?)/i;

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** The pause before the next try of a rate-limited call: the server's Retry-After when it names one, else double. */
export function rateLimitPause(message: string, previousMs: number, limits: { baseMs: number; maxMs: number }): number {
    const named = RETRY_AFTER.exec(message);

    if (named !== null) {
        return Math.ceil(Number(named[1]) * 1000);
    }

    return Math.min(Math.max(previousMs * 2, limits.baseMs), limits.maxMs);
}

export interface PacingOptions {
    /** False when the caller lost its lease: stop waiting and fail the call. */
    keepAlive?: () => boolean;
    baseMs?: number;
    maxMs?: number;
    maxAttempts?: number;
    deadlineMs?: number;
}

/**
 * A call that waits out a rate limit and paces the calls after it: each try after a refusal waits the server's
 * Retry-After (else a doubling pause from `baseMs` to `maxMs`). The end of that wait is kept as a time, so a later
 * call waits only what is left of it. The calls after a refusal also keep a pace (at most `maxMs`) that each call
 * that passes halves. A thrown error and an answer that `refusalOf` reads as a refusal count alike; any other error
 * goes back at once.
 */
export function paced<A extends unknown[], R>(
    call: (...args: A) => Promise<R>,
    { keepAlive, baseMs = 1000, maxMs = 30_000, maxAttempts = 8, deadlineMs = 55_000 }: PacingOptions = {},
    refusalOf: (answer: R) => string | undefined = () => undefined
): (...args: A) => Promise<R> {
    // The pause between calls after a rate limit, and the time when the server's last named wait ends.
    let pace = 0;
    let coolUntil = 0;
    return async (...args) => {
        const deadline = Date.now() + deadlineMs;
        const wait = Math.max(coolUntil - Date.now(), pace);

        if (wait > 0) {
            if (Date.now() + wait >= deadline) {
                throw new Error("rate_limited: Retry-After exceeds this operation deadline; retry later");
            }
            await Bun.sleep(wait);
        }

        // Every rate-limit refusal keeps its wait, the last allowed attempt's too: `retry` gives up on that one before
        // it asks `shouldRetry`, and the next call must still wait out what the server named.
        const coolDown = (error: unknown): void => {
            const message = messageOf(error);

            if (RATE_LIMITED.test(message)) {
                const next = rateLimitPause(message, pace, { baseMs, maxMs });
                pace = Math.min(next, maxMs);
                coolUntil = Date.now() + next;
            }
        };
        const result = await retry(
            async () => {
                // Checked right before the call, not once per item: a pacing delay or a slow call before it may have
                // outlasted the lease, and the final SQLite fence cannot undo a remote write.
                if (keepAlive?.() === false) {
                    throw new Error("the sync lease was lost; the next pass pushes it");
                }

                let answer: R;

                try {
                    answer = await call(...args);
                } catch (error) {
                    coolDown(error);
                    throw error;
                }

                const refusal = refusalOf(answer);

                if (refusal !== undefined && RATE_LIMITED.test(refusal)) {
                    const error = new Error(refusal);
                    coolDown(error);
                    throw error;
                }

                return answer;
            },
            {
                maxAttempts,
                // The wait is already kept; an earlier attempt tries again only when that wait ends before the deadline.
                shouldRetry: (error) =>
                    RATE_LIMITED.test(messageOf(error)) && keepAlive?.() !== false && coolUntil < deadline,
                getDelay: () => Math.max(coolUntil - Date.now(), 0),
            }
        );
        pace = pace >= 2 * baseMs ? Math.floor(pace / 2) : 0;
        return result;
    };
}
