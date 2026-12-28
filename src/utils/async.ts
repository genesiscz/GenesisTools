/**
 * Shared async utilities for CLI tools.
 * Consolidates retry, debounce, throttle, and withTimeout.
 *
 * No logger import here, and no re-export of a module that has one: the dashboard web client reaches this file
 * through `net/pinned-fetch.ts`, and `logger/client-isolation.test.ts` fails when it pulls the Node logger in.
 * `AsyncOpQueue` (async-op-queue.ts) and the wakeful helpers (wakeful.ts) log, so they live in their own modules.
 */

// ============= Retry =============

interface RetryOptions {
    /** Maximum number of attempts. Default: 3 */
    maxAttempts?: number;
    /** Initial delay between retries in ms. Default: 1000 */
    delay?: number;
    /** Backoff strategy. Default: "exponential" */
    backoff?: "exponential" | "linear" | "fixed";
    /** Optional predicate to decide whether to retry on a given error. Default: always retry */
    shouldRetry?: (error: unknown) => boolean;
    /** Optional callback invoked before each retry */
    onRetry?: (attempt: number, delay: number) => void;
    /**
     * Optional: compute custom delay for a given attempt and error.
     * Overrides `delay` + `backoff` when provided.
     * Useful for rate-limit-aware backoff.
     */
    getDelay?: (attempt: number, error: unknown) => number;
}

/**
 * Retry an async operation with configurable backoff.
 */
export function retry<T>(operation: () => Promise<T>, options?: RetryOptions | number): Promise<T> {
    // Support legacy (maxAttempts, delay) positional call style
    const opts: RetryOptions = typeof options === "number" ? { maxAttempts: options } : (options ?? {});

    const { maxAttempts = 3, delay = 1000, backoff = "exponential", shouldRetry, onRetry } = opts;

    return new Promise((resolve, reject) => {
        let attempt = 0;

        const tryOperation = async () => {
            try {
                const result = await operation();
                resolve(result);
            } catch (error) {
                attempt++;
                if (attempt >= maxAttempts || (shouldRetry && !shouldRetry(error))) {
                    reject(error);
                    return;
                }

                let nextDelay: number;

                if (opts.getDelay) {
                    nextDelay = opts.getDelay(attempt, error);
                } else {
                    switch (backoff) {
                        case "linear":
                            nextDelay = delay * attempt;
                            break;
                        case "fixed":
                            nextDelay = delay;
                            break;
                        default: // exponential
                            nextDelay = delay * 2 ** (attempt - 1);
                    }
                }

                onRetry?.(attempt, nextDelay);
                setTimeout(tryOperation, nextDelay);
            }
        };

        tryOperation();
    });
}

/**
 * Create a getDelay function that uses longer delays for rate-limit errors.
 * Detects 429, "rate", "RESOURCE_EXHAUSTED", and "quota" in error messages.
 */
export function rateLimitAwareDelay(opts?: {
    baseDelay?: number;
    rateLimitMinDelay?: number;
}): (attempt: number, error: unknown) => number {
    const baseDelay = opts?.baseDelay ?? 500;
    const rateLimitMinDelay = opts?.rateLimitMinDelay ?? 15_000;

    return (attempt: number, error: unknown): number => {
        const msg = error instanceof Error ? error.message : String(error);
        const isRateLimit =
            msg.includes("429") ||
            /\brate[_\s-]?limit/i.test(msg) ||
            msg.includes("RESOURCE_EXHAUSTED") ||
            /\bquota\b/i.test(msg);

        const exponentialDelay = baseDelay * 2 ** (attempt - 1);

        if (isRateLimit) {
            return Math.max(exponentialDelay, rateLimitMinDelay);
        }

        return exponentialDelay;
    };
}

// ============= Debounce =============

/**
 * Create a debounced version of a function that delays invocation
 * until after `wait` milliseconds have elapsed since the last call.
 */
export function debounce<T extends (...args: never[]) => void>(
    func: T,
    wait: number
): (...args: Parameters<T>) => void {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    return (...args: Parameters<T>) => {
        if (timeout !== undefined) {
            clearTimeout(timeout);
        }
        timeout = setTimeout(() => func(...args), wait);
    };
}

// ============= Keyed rerun =============

interface RerunState {
    timer?: ReturnType<typeof setTimeout>;
    running: boolean;
    /** A trigger came after the running call took its inputs: one more call follows it. */
    dirty: boolean;
    delayMs: number;
}

export interface LaneWait {
    /** How long to wait for the work before it. Without it the wait ends only when that work does. */
    timeoutMs?: number;
}

/** The turn in a `SerialLane` did not come within `timeoutMs`; the work of this caller never started. */
export class LaneWaitTimeoutError extends Error {
    constructor(readonly timeoutMs: number) {
        super(`The work before it in the lane did not end within ${timeoutMs}ms`);
        this.name = "LaneWaitTimeoutError";
    }
}

/**
 * Runs one piece of work after the other, in the order they came, whoever asked for each. The lane never ends work
 * that runs: a caller bounds its own work, and `timeoutMs` bounds the wait for the work of the others.
 */
export class SerialLane {
    private tail: Promise<unknown> = Promise.resolve();
    private waiting = 0;

    /** Something runs or waits for its turn. */
    get busy(): boolean {
        return this.waiting > 0;
    }

    /**
     * Starts `work` once everything before it has ended. A failure reaches its own caller only. When its turn does not
     * come within `timeoutMs`, it leaves the lane with a `LaneWaitTimeoutError` and `work` never starts.
     */
    run<T>(work: () => Promise<T>, { timeoutMs }: LaneWait = {}): Promise<T> {
        this.waiting++;
        const before = this.tail;
        const turn =
            timeoutMs === undefined ? before : withTimeout(before, timeoutMs, new LaneWaitTimeoutError(timeoutMs));
        const done = turn.then(work).finally(() => {
            this.waiting--;
        });
        // Whoever comes next waits for `before` too: a caller that gave up must not let a second piece of work start.
        // It keeps no result, or a lane that lives long would hold every one of them.
        this.tail = Promise.allSettled([before, done]).then(() => undefined);
        return done;
    }

    /** True once the work that is in the lane now has ended, false when that takes longer than `timeoutMs`. */
    async idle({ timeoutMs }: LaneWait = {}): Promise<boolean> {
        const ended = this.tail.then(() => true);
        if (timeoutMs === undefined) {
            return ended;
        }

        // The tail never rejects, so the only failure here is the time that ran out.
        return withTimeout(ended, timeoutMs).catch(() => false);
    }
}

/**
 * Calls `run(key)` `delayMs` after the last `trigger(key)`, and never twice at once for one key. A trigger while a call
 * runs marks the key dirty, and exactly one more call follows that one (after the delay again, so triggers that keep
 * coming still share it). The call says when it took its inputs with `started()`: a trigger before that is covered by
 * the call and asks for no rerun. A call that throws goes to `onError`; the key stays usable.
 */
export class KeyedRerun<K> {
    private readonly keys = new Map<K, RerunState>();
    private stopped = false;

    constructor(
        private readonly options: {
            run: (key: K, started: () => void) => Promise<unknown>;
            onError?: (key: K, error: unknown) => void;
        }
    ) {}

    trigger(key: K, delayMs: number): void {
        if (this.stopped) {
            return;
        }

        const state = this.keys.get(key) ?? { running: false, dirty: false, delayMs };
        state.delayMs = delayMs;
        this.keys.set(key, state);

        if (state.running) {
            state.dirty = true;
            return;
        }

        this.arm(key, state);
    }

    /** A call is waiting for its delay or running. */
    get busy(): boolean {
        return this.keys.size > 0;
    }

    /** Cancels every waiting call. A running call finishes and is not repeated. */
    stop(): void {
        this.stopped = true;

        for (const [key, state] of this.keys) {
            clearTimeout(state.timer);
            state.timer = undefined;

            if (!state.running) {
                this.keys.delete(key);
            }
        }
    }

    private arm(key: K, state: RerunState): void {
        clearTimeout(state.timer);
        state.timer = setTimeout(() => this.fire(key, state), state.delayMs);
    }

    private fire(key: K, state: RerunState): void {
        state.timer = undefined;
        state.dirty = false;
        const call = async () => {
            try {
                await this.options.run(key, () => {
                    state.dirty = false;
                });
            } catch (error) {
                this.options.onError?.(key, error);
            }
        };
        // Set before `run` starts, so a trigger from inside the call marks it dirty instead of arming a second one.
        state.running = true;
        void call().finally(() => {
            state.running = false;

            if (state.dirty && !this.stopped) {
                state.dirty = false;
                this.arm(key, state);
            } else {
                this.keys.delete(key);
            }
        });
    }
}

// ============= Throttle =============

/**
 * Create a throttled version of a function that only invokes
 * once per `limit` milliseconds.
 */
export function throttle<T extends (...args: never[]) => void>(
    func: T,
    limit: number
): (...args: Parameters<T>) => void {
    let inThrottle = false;
    return (...args: Parameters<T>) => {
        if (!inThrottle) {
            func(...args);
            inThrottle = true;
            setTimeout(() => {
                inThrottle = false;
            }, limit);
        }
    };
}

// ============= Timeout =============

/**
 * Race a promise against a timeout. Rejects with `timeoutError` (or a default error)
 * if the promise doesn't resolve within `timeoutMs`.
 */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutError?: Error): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(timeoutError || new Error(`Operation timed out after ${timeoutMs}ms`));
        }, timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        clearTimeout(timer);
    });
}

// ============= Abortable Sleep =============

/**
 * Sleep for `ms` milliseconds, honoring an optional AbortSignal.
 * Rejects with `signal.reason` (or a generic AbortError) when the signal fires;
 * resolves normally once the timer elapses.
 *
 * Use instead of `Bun.sleep(ms)` in retry/backoff loops where callers may
 * abort (e.g. user-driven crawl cancellation).
 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(signal.reason ?? new Error("Aborted"));
    }

    return new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
            clearTimeout(timer);
            reject(signal?.reason ?? new Error("Aborted"));
        };

        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * At most `limit` calls in any `windowMs`; each call waits for its free place, shared by all who hold the same limiter.
 * `clock` is for tests.
 */
export function createWindowLimiter({
    limit,
    windowMs,
    clock = { now: Date.now, sleep: abortableSleep },
}: {
    limit: number;
    windowMs: number;
    clock?: { now: () => number; sleep: (ms: number, signal?: AbortSignal) => Promise<void> };
}): (signal?: AbortSignal) => Promise<void> {
    /** The times of the places given out, oldest first; a place may lie in the future. */
    const taken: number[] = [];
    return async (signal) => {
        const now = clock.now();

        while (taken.length > 0 && taken[0] <= now - windowMs) {
            taken.shift();
        }

        const at = taken.length < limit ? now : Math.max(now, taken[taken.length - limit] + windowMs);
        taken.push(at);

        if (at > now) {
            await clock.sleep(at - now, signal);
        }
    };
}

export { untilAborted } from "./until-aborted";

// ============= Concurrent Map =============

interface ConcurrentMapOptions<T, R> {
    /** Items to process */
    items: T[];
    /** Async function to apply to each item */
    fn: (item: T) => Promise<R>;
    /** Max concurrent operations. Default: 5 */
    concurrency?: number;
    /** Called for each rejected item. If omitted, failures are silently skipped. */
    onError?: (item: T, error: unknown) => void;
}

/**
 * Map over items with bounded concurrency using Promise.allSettled.
 * Failed items are skipped (logged via onError) — a single failure doesn't abort the batch.
 */
export async function concurrentMap<T, R>({
    items,
    fn,
    concurrency = 5,
    onError,
}: ConcurrentMapOptions<T, R>): Promise<Map<T, R>> {
    // `!(>= 1)` also refuses NaN, which would end the loop after one empty batch and report success.
    if (!(concurrency >= 1)) {
        throw new Error(`concurrentMap: concurrency must be >= 1, got ${concurrency}`);
    }
    const result = new Map<T, R>();

    for (let i = 0; i < items.length; i += concurrency) {
        const batch = items.slice(i, i + concurrency);
        const settled = await Promise.allSettled(batch.map(fn));

        settled.forEach((entry, index) => {
            if (entry.status === "fulfilled") {
                result.set(batch[index], entry.value);
            } else {
                onError?.(batch[index], entry.reason);
            }
        });
    }

    return result;
}

// ============= Ordered Pool =============

/**
 * Runs `task` over the items with at most `jobs` at once; each worker takes the next item when it finishes one, and the
 * results keep the item order. On abort the workers take no new item; the results of the items they finished come back.
 * When a task throws, the workers take no new item, the tasks in flight finish, and then the first error is thrown.
 */
export async function mapPool<T, R>({
    items,
    jobs,
    signal,
    task,
}: {
    items: T[];
    jobs: number;
    signal?: AbortSignal;
    task: (item: T, index: number) => Promise<R>;
}): Promise<R[]> {
    const results: R[] = new Array(items.length);
    // Finished slots, so a task that returns undefined keeps its place and only never-started items drop out.
    const finished: boolean[] = new Array(items.length).fill(false);
    let next = 0;

    let failed = false;
    let firstError: unknown;

    async function worker(): Promise<void> {
        while (!failed && next < items.length && !signal?.aborted) {
            const index = next++;
            try {
                results[index] = await task(items[index], index);
                finished[index] = true;
            } catch (error) {
                if (!failed) {
                    failed = true;
                    firstError = error;
                }

                throw error;
            }
        }
    }

    // NaN survives the clamp and would start no worker, so the pool would report success without running anything.
    const workers = Number.isNaN(jobs) ? 1 : Math.max(1, Math.min(jobs, items.length));
    await Promise.allSettled(Array.from({ length: workers }, worker));

    if (failed) {
        throw firstError;
    }

    return results.filter((_, index) => finished[index]);
}

// ============= All or abort =============

/**
 * Runs the tasks at the same time, each with a signal that follows `signal`. When one task throws, the signal of the
 * others is aborted, every task is awaited, and then the first error is thrown: no task still runs or writes after
 * the caller sees the failure. The results keep the task order.
 */
export async function allOrAbort<T>({
    signal,
    tasks,
}: {
    signal: AbortSignal;
    tasks: readonly ((signal: AbortSignal) => Promise<T>)[];
}): Promise<T[]> {
    const controller = new AbortController();
    const shared = AbortSignal.any([signal, controller.signal]);
    const results: T[] = new Array(tasks.length);
    const errors: unknown[] = [];

    await Promise.all(
        tasks.map(async (task, index) => {
            try {
                results[index] = await task(shared);
            } catch (error) {
                errors.push(error);
                controller.abort(error);
            }
        })
    );

    if (errors.length > 0) {
        throw errors[0];
    }

    return results;
}
