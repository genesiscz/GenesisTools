import { untilAborted } from "@genesiscz/utils/async";
import { sha256Json } from "@genesiscz/utils/hash";
import { logger } from "@genesiscz/utils/logger";
import { profiler } from "@genesiscz/utils/profile";
import type { Operation } from "../modes/catalog";

export type ProbeResult<T> =
    | { kind: "ok"; value: T }
    | { kind: "empty" | "failed" | "unavailable" | "cancelled" | "timeout" | "stale"; reason: string };
export interface ProbeScope {
    signal: AbortSignal;
    dispose(cleanup: () => void): void;
}
interface Measure {
    operation: Operation;
    id: string;
    queueMs: number;
    activeMs: number;
    cleanupMs: number;
    hit: boolean;
    kind: ProbeResult<unknown>["kind"];
}
interface Request<T> {
    operation: Operation;
    id: string;
    key: string;
    submitted: number;
    generation: number;
    timeoutMs: number;
    deadline: AbortSignal;
    signal?: AbortSignal;
    run: (scope: ProbeScope) => Promise<ProbeResult<T>>;
    observe?: (data: Measure) => void;
}
const prof = profiler.scope("meetings-parts");
const { log } = logger.scoped("meetings-parts");

// Only for pure in-process comparisons. Native adapters own their child and
// kill/reap it before returning. Nothing in this cache can publish a result.
export class ProbeSession {
    private readonly cache = new Map<string, ProbeResult<unknown>>();
    private epoch = 0;
    get generation() {
        return this.epoch;
    }
    invalidate() {
        this.epoch++;
        this.cache.clear();
    }

    async execute<T>(r: Request<T>) {
        const start = performance.now();
        const cleanups: Array<() => void> = [];
        let finish: (() => void) | undefined;
        try {
            finish = prof.start(`${r.operation}.${r.id}`);
        } catch (error) {
            log.debug({ error, operation: r.operation, id: r.id }, "probe profiler did not start");
        }
        const queueMs = start - r.submitted;
        const signal = r.signal ? AbortSignal.any([r.signal, r.deadline]) : r.deadline;
        const interrupted = (): ProbeResult<T> | undefined => {
            if (r.signal?.aborted) {
                return { kind: "cancelled", reason: "caller aborted" };
            }
            if (r.deadline.aborted || performance.now() - r.submitted >= r.timeoutMs) {
                return { kind: "timeout", reason: "deadline reached" };
            }
            if (this.epoch !== r.generation) {
                return { kind: "stale", reason: "inputs invalidated" };
            }
        };
        let hit = false;
        const run = async (): Promise<ProbeResult<T>> => {
            const skipped = interrupted();
            if (skipped) {
                return skipped;
            }
            const cached = this.cache.get(r.key);
            if (cached) {
                hit = true;
                // The key seals the operation, binding version, context and input.
                return structuredClone(cached) as ProbeResult<T>;
            }
            const result = await untilAborted(
                r.run({
                    signal,
                    dispose: (fn) => {
                        signal.throwIfAborted();
                        cleanups.push(fn);
                    },
                }),
                signal
            );
            return interrupted() ?? result;
        };
        let result: ProbeResult<T>;
        try {
            result = await run();
        } catch (error) {
            result = interrupted() ?? {
                kind: "failed",
                reason: error instanceof Error ? error.message : "adapter failed",
            };
        }
        const completed = performance.now();
        for (const release of cleanups.reverse()) {
            try {
                release();
            } catch {
                result = { kind: "failed", reason: "cleanup failed" };
            }
        }
        result = interrupted() ?? result;
        const cost: Measure = Object.freeze({
            queueMs,
            activeMs: completed - start,
            cleanupMs: performance.now() - completed,
            kind: result.kind,
            hit,
            operation: r.operation,
            id: r.id,
        });
        try {
            finish?.();
            r.observe?.(cost);
        } catch (error) {
            // Profiling must not change behavior.
            log.debug({ error, operation: r.operation, id: r.id }, "probe cost was not recorded");
        }
        // An observer can invalidate the session while recording the cost.
        result = interrupted() ?? result;
        if (!hit && (result.kind === "ok" || result.kind === "empty")) {
            if (this.cache.size >= 32) {
                this.cache.clear();
            }
            this.cache.set(r.key, structuredClone(result));
        }
        return { ...cost, ...result, outputDigest: sha256Json(result) };
    }
}
