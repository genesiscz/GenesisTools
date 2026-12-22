import { logger } from "@genesiscz/utils/logger";
import { untilAborted } from "@genesiscz/utils/until-aborted";
import type { PlannerModel } from "./live-contract";
import { type LivePlanner, livePlanner, type PlannerFactory } from "./live-planner";

const log = logger.child({ component: "control:planner-kept" });

/** A conversation keeps every window it saw. After this many runs a new one takes over, before the old one is full. */
const RUNS = 20;
const OPEN_MS = 60_000;

interface Kept {
    /** Rejects when the user may not use this model. */
    opened: Promise<LivePlanner>;
    ready: Promise<void>;
    planner?: LivePlanner;
    runs: number;
}

/**
 * One planner for all runs of a conversation, so only its first start takes seconds, and that can happen before the
 * first command. A run gets a lease: it closes the lease, and the planner stays open.
 */
export class PlannerKeeper {
    private readonly life = new AbortController();
    private kept?: Kept;

    constructor(private readonly open: PlannerFactory = livePlanner) {}

    /** Opens the planner ahead of the first run. A failure shows in the run that needs a planner. */
    warm(model: PlannerModel) {
        this.take(model);
    }

    readonly lease: PlannerFactory = async (model) => {
        const kept = this.take(model);
        const planner = await kept.opened;
        return {
            prepare: ({ signal }) => untilAborted(kept.ready, signal),
            plan: async (request) => {
                let stoppedByRun = false;
                try {
                    return await planner.plan({
                        ...request,
                        onText(chunk) {
                            try {
                                request.onText(chunk);
                            } catch (error) {
                                stoppedByRun = true;
                                throw error;
                            }
                        },
                    });
                } catch (error) {
                    if (!stoppedByRun && !request.signal.aborted) {
                        this.drop(kept);
                    }
                    throw error;
                }
            },
            close: () => {
                kept.runs++;
                if (kept.runs === RUNS && this.kept === kept) {
                    this.drop(kept);
                    this.warm(model);
                }
            },
        };
    };

    close() {
        this.life.abort();
        if (this.kept) {
            this.drop(this.kept);
        }
    }

    private take(model: PlannerModel): Kept {
        this.life.signal.throwIfAborted();
        if (this.kept?.planner?.usable === false) {
            this.drop(this.kept);
        }
        this.kept ??= this.start(model);
        return this.kept;
    }

    private start(model: PlannerModel): Kept {
        const { signal } = this.life;
        const opened = this.open(model).then((planner) => {
            kept.planner = planner;
            signal.throwIfAborted();
            return planner;
        });
        const ready = opened.then((planner) => planner.prepare?.({ signal, timeoutMs: OPEN_MS }));
        const kept: Kept = { opened, ready, runs: 0 };
        ready.catch((error: unknown) => {
            log.debug({ error }, "the planner did not open; the next run opens another one");
            this.drop(kept);
        });
        return kept;
    }

    private drop(kept: Kept) {
        if (this.kept === kept) {
            this.kept = undefined;
        }
        kept.planner?.close();
    }
}
