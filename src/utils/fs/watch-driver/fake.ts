import type { WatchChange, WatchChanges, WatchDriver, WatchedRoot, WatchLoss } from "./types";

interface FakeRoot {
    instance: string;
    generation: number;
    seq: number;
    events: Array<{ seq: number; change: WatchChange }>;
    pendingLoss: WatchLoss | null;
    holds: number;
    releases: Array<() => void>;
}

export type FakeWatchDriver = WatchDriver & {
    emit(root: string, changes: WatchChange[]): void;
    lose(root: string, reason: WatchLoss): void;
    hold(root: string): () => void;
    /** Every `release` call, in order. */
    readonly releaseCalls: Array<{ idleMs: number; dryRun: boolean }>;
    /** Every `close` of an open root, in order. */
    readonly closeCalls: Array<{ root: string; end: boolean }>;
};

/**
 * The test member of `WatchDriver`. `emit` queues changes, `lose` makes the next answer a loss (a `fresh-instance` loss
 * also starts a new instance), and `hold` keeps the next fence open until the returned function runs or `fenceMs` ends.
 */
export function fakeDriver(): FakeWatchDriver {
    const roots = new Map<string, FakeRoot>();
    const releaseCalls: Array<{ idleMs: number; dryRun: boolean }> = [];
    const closeCalls: Array<{ root: string; end: boolean }> = [];

    const stateOf = (root: string): FakeRoot => {
        let state = roots.get(root);

        if (!state) {
            state = {
                instance: "fake-1",
                generation: 1,
                seq: 0,
                events: [],
                pendingLoss: null,
                holds: 0,
                releases: [],
            };
            roots.set(root, state);
        }

        return state;
    };

    const waitForRelease = (state: FakeRoot, fenceMs: number, signal?: AbortSignal): Promise<boolean> => {
        if (signal?.aborted) {
            return Promise.resolve(false);
        }

        if (state.holds === 0) {
            return Promise.resolve(true);
        }

        return new Promise((resolve) => {
            // Release, timeout and abort all settle through `finish`, which also drops the release callback and the
            // abort listener, so a root held across many timed-out fences keeps none of them.
            const finish = (ok: boolean) => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                const index = state.releases.indexOf(done);
                if (index >= 0) {
                    state.releases.splice(index, 1);
                }
                resolve(ok);
            };
            const done = () => finish(true);
            const onAbort = () => finish(false);
            const timer = setTimeout(() => finish(false), fenceMs);
            state.releases.push(done);
            signal?.addEventListener("abort", onAbort, { once: true });
        });
    };

    const watchedRoot = (root: string): WatchedRoot => {
        const state = stateOf(root);
        // Per handle: a root opened again must not bring an earlier, closed handle back to life.
        let closed = false;

        return {
            get instance() {
                return state.instance;
            },
            async changesSince(since, options): Promise<WatchChanges> {
                const started = performance.now();

                if (closed) {
                    return { kind: "lost", reason: "closed" };
                }

                const released = await waitForRelease(state, options.fenceMs, options.signal);

                if (!released) {
                    return { kind: "lost", reason: "fence-timeout" };
                }

                if (state.pendingLoss) {
                    const reason = state.pendingLoss;
                    state.pendingLoss = null;
                    return { kind: "lost", reason };
                }

                const clock = `${state.instance}:${state.seq}`;
                const fenceMs = performance.now() - started;

                if (since === null) {
                    return { kind: "changes", clock, changes: [], fenceMs };
                }

                const split = since.lastIndexOf(":");
                const sinceInstance = since.slice(0, split);
                const sinceSeq = Number(since.slice(split + 1));

                if (sinceInstance !== state.instance || !Number.isInteger(sinceSeq)) {
                    return {
                        kind: "lost",
                        reason: "fresh-instance",
                        detail: `clock ${since} is from another instance`,
                    };
                }

                const changes = state.events.filter((event) => event.seq > sinceSeq).map((event) => event.change);
                return { kind: "changes", clock, changes, fenceMs };
            },
            async close(options) {
                if (!closed) {
                    closeCalls.push({ root, end: options?.end ?? false });
                }

                closed = true;
            },
        };
    };

    return {
        facts: { outlivesProcess: false, fence: "own-cookie", fencesLinkedWorktrees: true },
        available: async () => ({ ok: true, version: "fake" }),
        open: async (spec) => ({ ok: true, watched: watchedRoot(spec.root) }),
        releaseCalls,
        closeCalls,
        release: async (options) => {
            releaseCalls.push({ idleMs: options.idleMs, dryRun: options.dryRun ?? false });
            return { ok: true, released: [], kept: [], forgotten: [] };
        },
        dispose: async () => {
            roots.clear();
        },
        emit(root, changes) {
            const state = stateOf(root);

            for (const change of changes) {
                state.seq += 1;
                state.events.push({ seq: state.seq, change });
            }
        },
        lose(root, reason) {
            const state = stateOf(root);
            state.pendingLoss = reason;

            if (reason === "fresh-instance") {
                state.generation += 1;
                state.instance = `fake-${state.generation}`;
                state.events = [];
            }
        },
        hold(root) {
            const state = stateOf(root);
            state.holds += 1;
            let released = false;

            return () => {
                if (released) {
                    return;
                }

                released = true;
                state.holds -= 1;

                if (state.holds === 0) {
                    for (const release of state.releases.splice(0)) {
                        release();
                    }
                }
            };
        },
    };
}
