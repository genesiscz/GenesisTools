import { logger } from "@genesiscz/utils/logger";
import { untilAborted } from "@genesiscz/utils/until-aborted";
import type { LivePlanner, PlanReceipt, PlanRequest } from "./live-planner";

const log = logger.child({ component: "control:planner-late" });

/**
 * How long the first word may take before the same question goes out again. Measured on 2026-12-22 with a ChatGPT
 * subscription: 121 of 126 requests wrote their first word within 2.4 s (median 0.8 s). The other 5 were silent for 21
 * to 28 s, and a second request beside each of them answered in 0.6 to 1.2 s.
 */
const LATE_MS = 3_500;

/** Asks a second time when the first request stays silent. The one that writes first is read, and the other one ends. */
export class SecondRequestPlanner implements LivePlanner {
    private secondReady?: Promise<void>;

    constructor(
        private readonly first: LivePlanner,
        private readonly second: LivePlanner = first,
        private readonly lateMs = LATE_MS
    ) {}

    get usable() {
        return this.first.usable;
    }

    async prepare(turn: { signal: AbortSignal; timeoutMs: number }) {
        if (this.second !== this.first) {
            this.secondReady = Promise.resolve(this.second.prepare?.(turn));
            this.secondReady.catch((error: unknown) =>
                log.debug({ error }, "no second planner; a late one is waited for")
            );
        }
        await this.first.prepare?.(turn);
    }

    async plan(request: PlanRequest): Promise<PlanReceipt> {
        const started = performance.now();
        const heard = Promise.withResolvers<void>();
        const stops: AbortController[] = [];
        const asked: Promise<PlanReceipt>[] = [];
        let writer: number | undefined;
        let firstTextMs: number | undefined;
        const ask = async (planner: LivePlanner, ready?: Promise<void>) => {
            const index = stops.length;
            const stop = new AbortController();
            stops.push(stop);
            if (ready) {
                const limit = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(request.timeoutMs)]);
                await untilAborted(ready, limit);
            }

            const receipt = await planner.plan({
                ...request,
                signal: AbortSignal.any([request.signal, stop.signal]),
                onText(chunk) {
                    if (writer === undefined) {
                        writer = index;
                        firstTextMs = performance.now() - started;
                        heard.resolve();
                        for (const other of stops.filter((_, at) => at !== index)) {
                            other.abort();
                        }
                    }

                    if (writer === index) {
                        request.onText(chunk);
                    }
                },
            });

            // It ended while the other one still writes, so its receipt says nothing about the plan.
            stop.signal.throwIfAborted();
            return receipt;
        };
        asked.push(ask(this.first));
        const late = setTimeout(() => {
            asked.push(ask(this.second, this.secondReady));
            heard.resolve();
        }, this.lateMs);

        try {
            await Promise.race([heard.promise, asked[0].catch(() => {})]);
            clearTimeout(late);
            const receipt = await Promise.any(asked);
            return {
                ...receipt,
                firstTextMs,
                totalMs: performance.now() - started,
                ...(asked.length > 1 ? { secondRequest: true } : {}),
            };
        } catch (error) {
            request.signal.throwIfAborted();
            // The one that wrote says what went wrong. Without a word from either, the first one does.
            throw error instanceof AggregateError ? error.errors[writer ?? 0] : error;
        } finally {
            clearTimeout(late);
            for (const stop of stops) {
                stop.abort();
            }
        }
    }

    close() {
        this.first.close();
        if (this.second !== this.first) {
            this.second.close();
        }
    }
}
