import { logger } from "@genesiscz/utils/logger";
import { type ProgressListener, percentOf } from "@genesiscz/utils/progress";
import type { Run } from "./protocol";

const { log } = logger.scoped("readout-service");

interface Active {
    run: Run;
    stop: AbortController;
}

type Work = (context: { signal: AbortSignal; progress: ProgressListener }) => Promise<unknown>;

/** One piece of work for each analysis at a time, and the last word about each of them. */
export class Runs {
    private readonly active = new Map<string, Active>();
    private readonly last = new Map<string, Run>();

    constructor(private readonly tell: (run: Run) => void) {}

    get isBusy(): boolean {
        return this.active.size > 0;
    }

    of(analysis: string): Run | null {
        return this.active.get(analysis)?.run ?? this.last.get(analysis) ?? null;
    }

    /** Answers the running one when there is one: a second click is no second run. */
    start(analysis: string, kind: Run["kind"], work: Work): Run {
        const running = this.active.get(analysis);

        if (running) {
            return running.run;
        }

        const stop = new AbortController();
        const first: Run = { analysis, kind, state: "running", message: "", share: 0 };
        this.active.set(analysis, { run: first, stop });
        this.tell(first);
        void this.follow(analysis, kind, stop, work);
        return first;
    }

    stop(analysis: string): boolean {
        const running = this.active.get(analysis);
        running?.stop.abort(new Error("stopped"));
        return running !== undefined;
    }

    stopAll(): void {
        for (const { stop } of this.active.values()) {
            stop.abort(new Error("the service ends"));
        }
    }

    private async follow(analysis: string, kind: Run["kind"], stop: AbortController, work: Work): Promise<void> {
        const end = (state: Run["state"], message: string): void => {
            const run: Run = { analysis, kind, state, message, share: state === "done" ? 1 : 0 };
            this.active.delete(analysis);
            this.last.set(analysis, run);
            this.tell(run);
        };

        try {
            await work({
                signal: stop.signal,
                progress: (event) => {
                    const run: Run = {
                        analysis,
                        kind,
                        state: "running",
                        message: event.message,
                        share: percentOf(event) / 100,
                    };
                    const own = this.active.get(analysis);

                    if (own) {
                        own.run = run;
                        this.tell(run);
                    }
                },
            });
            end("done", "");
        } catch (error) {
            if (stop.signal.aborted) {
                end("stopped", "");
                return;
            }

            log.warn({ error, analysis, kind }, "the work for a readout failed");
            end("failed", error instanceof Error ? error.message : String(error));
        }
    }
}
