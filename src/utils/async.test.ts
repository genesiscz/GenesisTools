import { afterEach, beforeEach, describe, expect, it, jest, test } from "bun:test";
import {
    allOrAbort,
    concurrentMap,
    createWindowLimiter,
    debounce,
    KeyedRerun,
    LaneWaitTimeoutError,
    mapPool,
    rateLimitAwareDelay,
    retry,
    SerialLane,
    throttle,
    withTimeout,
} from "./async";
import { SharedReads } from "./shared-reads";

// Bun supports advanceTimersByTime at runtime but the type definitions are incomplete
declare module "bun:test" {
    namespace jest {
        function advanceTimersByTime(ms: number): void;
    }
}

describe("retry", () => {
    it("resolves on first try", async () => {
        expect(await retry(async () => "success")).toBe("success");
    });

    it("retries and succeeds on second attempt", async () => {
        let attempt = 0;
        const result = await retry(
            async () => {
                attempt++;

                if (attempt < 2) {
                    throw new Error("fail");
                }

                return "success";
            },
            { maxAttempts: 3, delay: 10 }
        );
        expect(result).toBe("success");
        expect(attempt).toBe(2);
    });

    it("rejects after exhausting all retries", async () => {
        let attempt = 0;
        await expect(
            retry(
                async () => {
                    attempt++;
                    throw new Error("always fails");
                },
                { maxAttempts: 3, delay: 10 }
            )
        ).rejects.toThrow("always fails");
        expect(attempt).toBe(3);
    });

    it("respects shouldRetry predicate", async () => {
        let attempt = 0;
        await expect(
            retry(
                async () => {
                    attempt++;
                    throw new Error("fatal");
                },
                {
                    maxAttempts: 5,
                    delay: 10,
                    shouldRetry: (err) => !(err instanceof Error && err.message === "fatal"),
                }
            )
        ).rejects.toThrow("fatal");
        expect(attempt).toBe(1);
    });

    it("calls onRetry callback", async () => {
        const retries: Array<{ attempt: number; delay: number }> = [];
        let attempt = 0;
        await retry(
            async () => {
                attempt++;

                if (attempt < 3) {
                    throw new Error("fail");
                }

                return "ok";
            },
            {
                maxAttempts: 3,
                delay: 10,
                backoff: "fixed",
                onRetry: (a, d) => retries.push({ attempt: a, delay: d }),
            }
        );
        expect(retries).toEqual([
            { attempt: 1, delay: 10 },
            { attempt: 2, delay: 10 },
        ]);
    });

    it("supports legacy number argument", async () => {
        let attempt = 0;
        await expect(
            retry(async () => {
                attempt++;
                throw new Error("fail");
            }, 2)
        ).rejects.toThrow("fail");
        expect(attempt).toBe(2);
    });

    describe("backoff strategies", () => {
        it("exponential: delay doubles each retry", async () => {
            const delays: number[] = [];
            let attempt = 0;
            await retry(
                async () => {
                    attempt++;

                    if (attempt < 4) {
                        throw new Error("fail");
                    }

                    return "ok";
                },
                { maxAttempts: 4, delay: 10, backoff: "exponential", onRetry: (_a, d) => delays.push(d) }
            );
            expect(delays).toEqual([10, 20, 40]);
        });

        it("linear: delay increases linearly", async () => {
            const delays: number[] = [];
            let attempt = 0;
            await retry(
                async () => {
                    attempt++;

                    if (attempt < 4) {
                        throw new Error("fail");
                    }

                    return "ok";
                },
                { maxAttempts: 4, delay: 10, backoff: "linear", onRetry: (_a, d) => delays.push(d) }
            );
            expect(delays).toEqual([10, 20, 30]);
        });

        it("fixed: delay stays constant", async () => {
            const delays: number[] = [];
            let attempt = 0;
            await retry(
                async () => {
                    attempt++;

                    if (attempt < 4) {
                        throw new Error("fail");
                    }

                    return "ok";
                },
                { maxAttempts: 4, delay: 10, backoff: "fixed", onRetry: (_a, d) => delays.push(d) }
            );
            expect(delays).toEqual([10, 10, 10]);
        });
    });
});

describe("debounce", () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    it("only fires after wait period", () => {
        let callCount = 0;
        const debounced = debounce(() => {
            callCount++;
        }, 100);
        debounced();
        expect(callCount).toBe(0);
        jest.advanceTimersByTime(100);
        expect(callCount).toBe(1);
    });

    it("resets timer on subsequent calls", () => {
        let callCount = 0;
        const debounced = debounce(() => {
            callCount++;
        }, 100);
        debounced();
        jest.advanceTimersByTime(50);
        debounced();
        jest.advanceTimersByTime(50);
        expect(callCount).toBe(0);
        jest.advanceTimersByTime(50);
        expect(callCount).toBe(1);
    });

    it("passes arguments to the original function", () => {
        let received: string[] = [];
        const debounced = debounce((...args: string[]) => {
            received = args;
        }, 100);
        debounced("a", "b");
        jest.advanceTimersByTime(100);
        expect(received).toEqual(["a", "b"]);
    });
});

describe("SerialLane", () => {
    test("a caller whose turn does not come in time leaves, and nothing starts beside the work that still runs", async () => {
        const lane = new SerialLane();
        const first = Promise.withResolvers<string>();
        const started: string[] = [];
        const work = (name: string) => async () => {
            started.push(name);
            return name;
        };
        const running = lane.run(() => first.promise);
        const late = lane.run(work("late"), { timeoutMs: 1 });
        const next = lane.run(work("next"));

        await expect(late).rejects.toBeInstanceOf(LaneWaitTimeoutError);
        expect(await lane.idle({ timeoutMs: 1 })).toBe(false);
        expect(started).toEqual([]);
        expect(lane.busy).toBe(true);

        first.resolve("first");
        expect(await running).toBe("first");
        expect(await next).toBe("next");
        expect(await lane.run(work("in time"), { timeoutMs: 1000 })).toBe("in time");
        expect(await lane.idle({ timeoutMs: 1000 })).toBe(true);
        expect(started).toEqual(["next", "in time"]);
        expect(lane.busy).toBe(false);
    });

    test("a failure reaches its own caller only", async () => {
        const lane = new SerialLane();
        const failing = lane.run(async () => {
            throw new Error("first");
        });
        const next = lane.run(async () => "next");
        await expect(failing).rejects.toThrow("first");
        expect(await next).toBe("next");
        expect(await lane.idle()).toBe(true);
    });
});

describe("KeyedRerun", () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    /** Lets the promise callbacks queued by a finished call run. */
    const settle = async () => {
        for (let i = 0; i < 5; i++) {
            await Promise.resolve();
        }
    };

    /** A rerun whose calls wait for `finish()`; `calls` lists the key of each call as it starts. */
    function controlled(options: { callStarted?: boolean } = {}) {
        const calls: string[] = [];
        const pending: Array<{ started: () => void; finish: () => void }> = [];
        const rerun = new KeyedRerun<string>({
            run: (key, started) => {
                calls.push(key);
                if (options.callStarted !== false) {
                    started();
                }
                return new Promise<void>((resolve) => pending.push({ started, finish: resolve }));
            },
        });
        return { rerun, calls, pending };
    }

    it("runs once, the delay after the last trigger", () => {
        const { rerun, calls } = controlled();
        rerun.trigger("m1", 1000);
        jest.advanceTimersByTime(600);
        rerun.trigger("m1", 1000);
        jest.advanceTimersByTime(999);
        expect(calls).toEqual([]);
        jest.advanceTimersByTime(1);
        expect(calls).toEqual(["m1"]);
        expect(rerun.busy).toBe(true);
    });

    it("two triggers during a call give exactly one more call after it", async () => {
        const { rerun, calls, pending } = controlled();
        rerun.trigger("m1", 1000);
        jest.advanceTimersByTime(1000);
        rerun.trigger("m1", 1000);
        rerun.trigger("m1", 1000);
        jest.advanceTimersByTime(5000);
        expect(calls).toEqual(["m1"]);
        pending[0]!.finish();
        await settle();
        jest.advanceTimersByTime(1000);
        expect(calls).toEqual(["m1", "m1"]);
        pending[1]!.finish();
        await settle();
        jest.advanceTimersByTime(5000);
        expect(calls).toEqual(["m1", "m1"]);
        expect(rerun.busy).toBe(false);
    });

    it("a trigger before the call took its inputs is that call's, not a rerun", async () => {
        const { rerun, calls, pending } = controlled({ callStarted: false });
        rerun.trigger("m1", 1000);
        jest.advanceTimersByTime(1000);
        rerun.trigger("m1", 1000);
        pending[0]!.started();
        pending[0]!.finish();
        await settle();
        jest.advanceTimersByTime(5000);
        expect(calls).toEqual(["m1"]);
        expect(rerun.busy).toBe(false);
    });

    it("keys run independently, a failed call reaches onError, and stop cancels waiting calls", async () => {
        const errors: string[] = [];
        const calls: string[] = [];
        const rerun = new KeyedRerun<string>({
            run: async (key) => {
                calls.push(key);
                throw new Error(`${key} failed`);
            },
            onError: (_key, error) => errors.push(error instanceof Error ? error.message : String(error)),
        });
        rerun.trigger("m1", 100);
        rerun.trigger("m2", 300);
        jest.advanceTimersByTime(100);
        await settle();
        expect(calls).toEqual(["m1"]);
        expect(errors).toEqual(["m1 failed"]);
        rerun.stop();
        jest.advanceTimersByTime(1000);
        rerun.trigger("m3", 0);
        jest.advanceTimersByTime(1000);
        expect(calls).toEqual(["m1"]);
        expect(rerun.busy).toBe(false);
    });
});

describe("throttle", () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });
    afterEach(() => {
        jest.useRealTimers();
    });

    it("fires immediately on first call", () => {
        let callCount = 0;
        const throttled = throttle(() => {
            callCount++;
        }, 100);
        throttled();
        expect(callCount).toBe(1);
    });

    it("blocks calls within the limit period", () => {
        let callCount = 0;
        const throttled = throttle(() => {
            callCount++;
        }, 100);
        throttled();
        throttled();
        throttled();
        expect(callCount).toBe(1);
    });

    it("allows calls again after limit period", () => {
        let callCount = 0;
        const throttled = throttle(() => {
            callCount++;
        }, 100);
        throttled();
        jest.advanceTimersByTime(100);
        throttled();
        expect(callCount).toBe(2);
    });
});

describe("withTimeout", () => {
    it("resolves when promise completes before timeout", async () => {
        expect(await withTimeout(Promise.resolve("done"), 1000)).toBe("done");
    });

    it("rejects with default error on timeout", async () => {
        const slow = new Promise<string>((r) => setTimeout(() => r("late"), 5000));
        await expect(withTimeout(slow, 10)).rejects.toThrow("Operation timed out after 10ms");
    });

    it("rejects with custom error on timeout", async () => {
        const slow = new Promise<string>((r) => setTimeout(() => r("late"), 5000));
        await expect(withTimeout(slow, 10, new Error("custom"))).rejects.toThrow("custom");
    });
});

describe("concurrentMap", () => {
    it("processes all items", async () => {
        const result = await concurrentMap({ items: [1, 2, 3], fn: async (n) => n * 2, concurrency: 2 });
        expect(result.get(1)).toBe(2);
        expect(result.get(2)).toBe(4);
        expect(result.get(3)).toBe(6);
    });

    it("respects concurrency limit", async () => {
        let maxConcurrent = 0;
        let current = 0;
        await concurrentMap({
            items: [1, 2, 3, 4, 5],
            fn: async (n) => {
                current++;
                if (current > maxConcurrent) {
                    maxConcurrent = current;
                }
                await new Promise((r) => setTimeout(r, 10));
                current--;
                return n;
            },
            concurrency: 2,
        });
        expect(maxConcurrent).toBeLessThanOrEqual(2);
    });

    it("handles errors per item via onError", async () => {
        const errors: Array<{ item: number; error: unknown }> = [];
        const result = await concurrentMap({
            items: [1, 2, 3],
            fn: async (n) => {
                if (n === 2) {
                    throw new Error("fail");
                }

                return n * 10;
            },
            concurrency: 5,
            onError: (item, error) => errors.push({ item, error }),
        });
        expect(result.get(1)).toBe(10);
        expect(result.has(2)).toBe(false);
        expect(result.get(3)).toBe(30);
        expect(errors.length).toBe(1);
    });

    it("throws when concurrency < 1", async () => {
        await expect(concurrentMap({ items: [1], fn: async (n) => n, concurrency: 0 })).rejects.toThrow(
            "concurrency must be >= 1"
        );
    });
});

describe("retry with getDelay", () => {
    test("retries with custom getDelay", async () => {
        let attempt = 0;

        const result = await retry(
            async () => {
                attempt++;

                if (attempt < 3) {
                    throw new Error("transient");
                }

                return "success";
            },
            {
                maxAttempts: 5,
                getDelay: () => 10,
            }
        );

        expect(result).toBe("success");
        expect(attempt).toBe(3);
    });

    test("respects shouldRetry with getDelay", async () => {
        let attempt = 0;

        await expect(
            retry(
                async () => {
                    attempt++;
                    throw new Error("fatal");
                },
                {
                    maxAttempts: 5,
                    shouldRetry: () => false,
                    getDelay: () => 10,
                }
            )
        ).rejects.toThrow("fatal");

        expect(attempt).toBe(1);
    });
});

describe("rateLimitAwareDelay", () => {
    test("returns base exponential delay for normal errors", () => {
        const getDelay = rateLimitAwareDelay({ baseDelay: 100 });

        expect(getDelay(1, new Error("timeout"))).toBe(100);
        expect(getDelay(2, new Error("timeout"))).toBe(200);
        expect(getDelay(3, new Error("timeout"))).toBe(400);
    });

    test("returns at least rateLimitMinDelay for 429 errors", () => {
        const getDelay = rateLimitAwareDelay({
            baseDelay: 100,
            rateLimitMinDelay: 5000,
        });

        expect(getDelay(1, new Error("429 Too Many Requests"))).toBe(5000);
        expect(getDelay(2, new Error("429 Too Many Requests"))).toBe(5000);
        expect(getDelay(3, new Error("rate limit exceeded"))).toBe(5000);
    });

    test("detects quota and RESOURCE_EXHAUSTED errors", () => {
        const getDelay = rateLimitAwareDelay({ rateLimitMinDelay: 10000 });

        expect(getDelay(1, new Error("RESOURCE_EXHAUSTED"))).toBe(10000);
        expect(getDelay(1, new Error("quota exceeded"))).toBe(10000);
    });
});

describe("allOrAbort", () => {
    it("returns every result in task order", async () => {
        const signal = new AbortController().signal;
        const tasks = [async () => "video", async () => "audio"];
        expect(await allOrAbort({ signal, tasks })).toEqual(["video", "audio"]);
    });

    it("aborts the other task when one fails, and throws the first error only after both ended", async () => {
        const events: string[] = [];
        const failing = async () => {
            await Bun.sleep(5);
            events.push("audio failed");
            throw new Error("audio playlist is encrypted");
        };
        const running = (signal: AbortSignal) =>
            new Promise<string>((resolve) => {
                signal.addEventListener("abort", () => {
                    events.push("video stopped");
                    resolve("partial");
                });
            });

        await expect(allOrAbort({ signal: new AbortController().signal, tasks: [running, failing] })).rejects.toThrow(
            "audio playlist is encrypted"
        );
        expect(events).toEqual(["audio failed", "video stopped"]);
    });

    it("passes the caller's abort on to every task", async () => {
        const caller = new AbortController();
        const seen: boolean[] = [];
        const task = (signal: AbortSignal) =>
            new Promise<number>((resolve) => {
                signal.addEventListener("abort", () => {
                    seen.push(true);
                    resolve(0);
                });
            });
        const all = allOrAbort({ signal: caller.signal, tasks: [task, task] });
        caller.abort();
        expect(await all).toEqual([0, 0]);
        expect(seen).toEqual([true, true]);
    });
});

describe("mapPool", () => {
    it("takes no new item after a task throws and rejects once the tasks in flight finish", async () => {
        const started: number[] = [];
        let inFlightDone = false;
        const run = mapPool({
            items: [0, 1, 2, 3, 4, 5],
            jobs: 2,
            task: async (item) => {
                started.push(item);
                if (item === 0) {
                    throw new Error("boom");
                }

                await new Promise((resolve) => setTimeout(resolve, 20));
                inFlightDone = true;
                return item;
            },
        });

        await expect(run).rejects.toThrow("boom");
        expect(started).toEqual([0, 1]);
        expect(inFlightDone).toBe(true);
    });

    it("throws the error that came first in time, not the one of the lowest worker", async () => {
        const run = mapPool({
            items: [0, 1],
            jobs: 2,
            task: async (item) => {
                await new Promise((resolve) => setTimeout(resolve, item === 0 ? 30 : 5));
                throw new Error(item === 0 ? "second" : "first");
            },
        });

        await expect(run).rejects.toThrow("first");
    });
});

describe("a worker count that is not a number", () => {
    it("still runs every item of mapPool, one at a time", async () => {
        expect(await mapPool({ items: [1, 2], jobs: Number.NaN, task: async (item) => item * 2 })).toEqual([2, 4]);
    });

    it("is refused by concurrentMap, which would otherwise return nothing", async () => {
        await expect(concurrentMap({ items: [1], fn: async (item) => item, concurrency: Number.NaN })).rejects.toThrow(
            "concurrency must be >= 1"
        );
    });
});

describe("SharedReads", () => {
    const deferred = () => {
        const { promise, resolve, reject } = Promise.withResolvers<string>();
        return { promise, resolve, reject };
    };

    test("a caller that gives up ends only its own wait, and the next caller joins the same read", async () => {
        const reads = new SharedReads<string>({ limit: 2, idleMs: 60_000 });
        const slow = deferred();
        let loads = 0;
        const load = () => {
            loads++;
            return slow.promise;
        };
        const first = new AbortController();
        const gone = reads.use({ id: "a", key: "1", load, signal: first.signal }, async (value) => value);
        first.abort(new Error("the slider moved"));
        await expect(gone).rejects.toThrow("the slider moved");

        const next = reads.use({ id: "a", key: "1", load }, async (value) => `${value} used`);
        slow.resolve("read");
        expect(await next).toBe("read used");
        expect(loads).toBe(1);
        expect(await reads.use({ id: "a", key: "2", load: async () => "other" }, async (value) => value)).toBe("other");
    });

    test("a read that nobody waits for stops when another one starts, and a failed read is not kept", async () => {
        const reads = new SharedReads<string>({ limit: 2, idleMs: 60_000 });
        let stopped: AbortSignal | undefined;
        const caller = new AbortController();
        const gone = reads.use(
            {
                id: "a",
                key: "1",
                load: (signal) => {
                    stopped = signal;
                    return deferred().promise;
                },
                signal: caller.signal,
            },
            async (value) => value
        );
        caller.abort();
        await expect(gone).rejects.toThrow();
        expect(stopped?.aborted).toBe(false);

        const failing = reads.use(
            { id: "b", key: "1", load: () => Promise.reject(new Error("no file")) },
            async () => 0
        );
        await expect(failing).rejects.toThrow("no file");
        expect(stopped?.aborted).toBe(true);
        expect(await reads.use({ id: "b", key: "1", load: async () => "again" }, async (value) => value)).toBe("again");
    });

    test("a value over the limit is disposed after its last user, and an idle one after its time", async () => {
        const disposed: string[] = [];
        const reads = new SharedReads<string>({ limit: 1, idleMs: 5, dispose: (value) => disposed.push(value) });
        const work = deferred();
        const using = reads.use({ id: "a", key: "1", load: async () => "a" }, () => work.promise);
        const hold = deferred();
        const later = reads.use({ id: "b", key: "1", load: async () => "b" }, () => hold.promise);
        await Bun.sleep(0);
        expect(disposed).toEqual([]);
        work.resolve("done");
        await using;
        expect(disposed).toEqual(["a"]);
        hold.resolve("done");
        await later;
        await Bun.sleep(20);
        expect(disposed).toEqual(["a", "b"]);
    });
});

describe("createWindowLimiter", () => {
    it("lets the limit through at once and holds the next call until the window has passed", async () => {
        let now = 1000;
        const slept: number[] = [];
        const take = createWindowLimiter({
            limit: 3,
            windowMs: 10_000,
            clock: {
                now: () => now,
                sleep: async (ms) => {
                    slept.push(ms);
                },
            },
        });

        await Promise.all([take(), take(), take()]);
        expect(slept).toEqual([]);
        now = 4000;
        await take();
        expect(slept).toEqual([7000]);
        now = 40_000;
        await take();
        expect(slept).toEqual([7000]);
    });
});
