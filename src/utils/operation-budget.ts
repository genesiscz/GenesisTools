import { z } from "zod";

export const operationLimitsSchema = z.object({
    timeoutMs: z.number().int().min(1).max(300000).default(120000),
    maxActions: z.number().int().min(0).max(50).default(8),
    maxRequests: z.number().int().min(0).max(100).default(20),
});
export type OperationLimits = z.input<typeof operationLimitsSchema>;

export class OperationBudget {
    readonly limits;
    readonly signal: AbortSignal;
    readonly started: number;
    private readonly clock: { now(): number };
    private readonly deadline = new AbortController();
    private timer?: ReturnType<typeof setTimeout>;
    /** Time that did not count, because the operation waited for a person. */
    private held = 0;
    private heldSince?: number;
    actions = 0;
    requests = 0;
    constructor(options: OperationLimits & { signal?: AbortSignal; clock?: { now(): number } }) {
        this.clock = options.clock ?? { now: () => performance.now() };
        this.started = this.clock.now();
        this.limits = operationLimitsSchema.parse(options);
        this.signal = options.signal ? AbortSignal.any([options.signal, this.deadline.signal]) : this.deadline.signal;
        this.arm(this.limits.timeoutMs);
    }
    private arm(ms: number) {
        this.timer = setTimeout(
            () => this.deadline.abort(new DOMException("The operation timed out.", "TimeoutError")),
            Math.max(0, ms)
        );
        // The deadline must not keep a finished process alive.
        this.timer.unref?.();
    }
    private left() {
        const now = this.heldSince ?? this.clock.now();
        return Math.floor(this.limits.timeoutMs - (now - this.started - this.held));
    }
    /** Stops the clock while a person decides. The caller sets its own limit for that wait and must call `release`. */
    hold(): { release(): void } {
        if (this.heldSince !== undefined) {
            throw new Error("The operation is already on hold.");
        }
        this.remaining();
        clearTimeout(this.timer);
        this.heldSince = this.clock.now();
        let released = false;
        return {
            release: () => {
                // An old handle must not end a later hold.
                if (released || this.heldSince === undefined) {
                    return;
                }
                released = true;
                this.held += this.clock.now() - this.heldSince;
                this.heldSince = undefined;
                this.arm(this.left());
            },
        };
    }
    remaining(): number {
        this.signal.throwIfAborted();
        const remaining = this.left();
        if (remaining <= 0) {
            throw new Error("Operation deadline reached.");
        }
        return remaining;
    }
    take(kind: "action" | "request"): void {
        this.remaining();
        const count = kind === "action" ? this.actions : this.requests;
        const limit = kind === "action" ? this.limits.maxActions : this.limits.maxRequests;
        if (count >= limit) {
            throw new Error(`Operation ${kind} budget exhausted (${limit}).`);
        }
        if (kind === "action") {
            this.actions++;
        } else {
            this.requests++;
        }
    }
    snapshot() {
        return {
            actions: this.actions,
            requests: this.requests,
            elapsedMs: this.clock.now() - this.started,
            ...(this.held > 0 ? { heldMs: this.held } : {}),
            limits: this.limits,
        };
    }
}
