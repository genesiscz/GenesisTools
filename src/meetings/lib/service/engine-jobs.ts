import { mkdirSync } from "node:fs";
import { basename } from "node:path";
import type { SerialLane } from "@genesiscz/utils/async";
import { createWatcher, type WatcherOptions, type WatcherSubscription } from "@genesiscz/utils/fs/watcher";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { liveRecordingsDir } from "@genesiscz/utils/screen-recorder/live";
import { type ExecuteGuess, executeGuess } from "../engine-jobs/execute";
import type { GuessEvent } from "../engine-jobs/guess";
import {
    ENGINE_STEP_ORDER,
    ENGINE_STEPS,
    ENGINE_WAIT_TEXT,
    type EngineJob,
    type EngineWaitCode,
} from "../engine-jobs/job";
import { type EngineJobFacts, jobReadiness } from "../engine-jobs/readiness";
import type { EngineJobStore, JobChange } from "../engine-jobs/store";
import { errorText } from "../shared";

const { log } = logger.scoped("meetings-engine-jobs");

/** How often a waiting job is looked at when no event says something changed (power, a late transcript). */
const LOOK_WAITING_MS = 60_000;
/** While a job runs, a recording the transcript source starts is seen within this time; every other one tells by event. */
const LOOK_RUNNING_MS = 15_000;
/** A waiting job keeps the service from its idle exit this long after it was asked for: the usual provider delay. */
export const HOLD_WAITING_MS = 30 * 60_000;
const LINES_EVERY_MS = 1_000;
const WATCH_DEBOUNCE_MS = 250;

export interface MeetingEngineJobsOptions {
    jobs: EngineJobStore;
    store: MeetingStore;
    config: () => Promise<MeetingsConfig>;
    facts: EngineJobFacts;
    /** Shared with voice learning, so the two never do heavy work at the same time. */
    lane: SerialLane;
    notify: (job: EngineJob) => void;
    execute?: ExecuteGuess;
    now?: () => Date;
    /** False: no timer and no folder watch; a test calls `wake` itself. */
    watch?: false | { subscribe?: WatcherOptions["subscribe"] };
}

interface Run {
    id: string;
    controller: AbortController;
    /** A recording started: the job goes back to the queue instead of ending. */
    requeue: boolean;
}

/**
 * Runs the engine's queue, one job at a time, in the one service of a home. The queue itself is on disk
 * (`EngineJobStore`), so another process adds and cancels jobs by writing there; this class hears the folder, decides
 * what each waiting job waits for, and says it in the row. A recording that starts during a run stops the run and puts
 * the job back: a paused process would keep its memory and its workers, a stopped one costs the recording nothing.
 */
export class MeetingEngineJobs {
    private run?: Run;
    private looking?: Promise<void>;
    private again = false;
    private timer?: ReturnType<typeof setTimeout>;
    private closed = false;
    private holdUntil = 0;
    private readonly told = new Map<string, string>();
    private readonly subscriptions: WatcherSubscription[] = [];

    constructor(private readonly options: MeetingEngineJobsOptions) {}

    /** A run is going on: the service must not exit, not even for changed code. */
    get busy(): boolean {
        return this.run !== undefined;
    }

    /** Whether the service stays for these jobs. A job that waits for hours does not keep it (see ADR 0087). */
    get holds(): boolean {
        return this.busy || this.now().getTime() < this.holdUntil;
    }

    /** Saves what a dead service left as failed, then takes up the waiting jobs. */
    async start(): Promise<void> {
        for (const job of await this.options.jobs.settleCutOff()) {
            log.warn({ job: job.id, meeting: job.meeting }, "an engine run was cut off; it is marked as failed");
            this.tell(job);
        }

        if (this.options.watch !== false) {
            await this.listen(this.options.watch?.subscribe);
        }

        await this.wake();
    }

    /** Stops the run without touching its row: a reader sees that its process is gone, as after a crash. */
    stop(): void {
        this.closed = true;
        clearTimeout(this.timer);
        this.run?.controller.abort(new Error("The meetings service stopped."));

        for (const subscription of this.subscriptions) {
            void subscription.unsubscribe();
        }
    }

    /** Looks at every active job now. Calls during a look join it and bring one more. */
    wake(): Promise<void> {
        if (this.closed) {
            return Promise.resolve();
        }

        if (this.looking) {
            this.again = true;
            return this.looking;
        }

        this.looking = this.lookUntilQuiet().finally(() => {
            this.looking = undefined;
        });
        return this.looking;
    }

    /** Every active run and look has ended; for a test and for a stop that waits. */
    async settled(): Promise<void> {
        while (this.looking || this.run) {
            await (this.looking ?? this.options.lane.idle());
        }
    }

    private now(): Date {
        return this.options.now?.() ?? new Date();
    }

    private async lookUntilQuiet(): Promise<void> {
        do {
            this.again = false;

            try {
                await this.look();
            } catch (error) {
                log.warn({ error }, "the engine jobs could not be looked at; the next look tries again");
                this.arm(LOOK_WAITING_MS);
            }
        } while (this.again && !this.closed);
    }

    private async look(): Promise<void> {
        clearTimeout(this.timer);
        const { jobs, facts, store } = this.options;
        const active = jobs.list({ active: true }).reverse();
        await this.checkRun();
        const waiting = active.filter((job) => job.id !== this.run?.id && job.state !== "running");
        this.holdUntil = Math.max(0, ...waiting.map((job) => Date.parse(job.queuedAt) + HOLD_WAITING_MS));

        if (waiting.length > 0) {
            const config = await this.options.config();

            for (const job of waiting) {
                const ready = await jobReadiness({ job, store, config, facts, now: this.now() });

                if (this.closed) {
                    return;
                }

                if (ready.kind === "cancel") {
                    this.tell(await jobs.cancel(job.id, ready.text));
                } else if (ready.kind === "wait") {
                    await this.waits(job, ready.code);
                } else if (this.run || this.options.lane.busy) {
                    await this.waits(job, "other-job");
                } else {
                    this.begin(job);
                }
            }
        }

        if (this.run) {
            this.arm(LOOK_RUNNING_MS);
        } else if (waiting.length > 0) {
            this.arm(LOOK_WAITING_MS);
        }
    }

    /** The run whose job somebody cancelled stops, and so does one that a recording overtook. */
    private async checkRun(): Promise<void> {
        const { run } = this;

        if (!run || run.controller.signal.aborted) {
            return;
        }

        const state = this.options.jobs.read(run.id)?.state;

        if (state === undefined || state === "cancelled") {
            run.controller.abort(new Error("The job was cancelled."));
        } else if (state === "running" && (await this.options.facts.recording())) {
            run.requeue = true;
            run.controller.abort(new Error("A recording started."));
        }
    }

    private async waits(job: EngineJob, code: EngineWaitCode): Promise<void> {
        const state = code === "other-job" ? "queued" : "waiting";

        if (job.state === state && job.waitsFor?.code === code) {
            return;
        }

        const text = ENGINE_WAIT_TEXT[code];
        await this.change(job.id, { set: { state, waitsFor: { code, text } }, line: text });

        if (code === "other-job" && !this.run) {
            void this.options.lane.idle().then(() => this.wake());
        }
    }

    private begin(job: EngineJob): void {
        const run: Run = { id: job.id, controller: new AbortController(), requeue: false };
        this.run = run;
        void this.options.lane
            .run(() => this.work(job, run))
            .catch((error: unknown) => log.warn({ error, job: job.id }, "an engine job could not save its end"))
            .finally(() => {
                this.run = undefined;
                void this.wake();
            });
    }

    private async work(job: EngineJob, run: Run): Promise<void> {
        const total = ENGINE_STEP_ORDER.length;
        const started = await this.change(job.id, {
            set: {
                state: "running",
                waitsFor: undefined,
                startedAt: this.now().toISOString(),
                progress: { done: 0, total, step: ENGINE_STEPS.read },
            },
            line: "The engine starts.",
        });

        if (!started) {
            return;
        }

        const steps = this.steps(job.id);

        try {
            const result = await (this.options.execute ?? executeGuess)({
                meeting: job.meeting,
                signal: run.controller.signal,
                tell: steps.hear,
            });
            await steps.saved();
            const end = { endedAt: this.now().toISOString(), progress: { done: total, total, step: "Finished" } };
            const { calls, ...counted } = result;
            await this.change(job.id, {
                set: { ...end, state: "done", result: counted, ...(calls.length ? { calls } : {}) },
                line: `Done. New guesses: ${result.guesses}. New questions: ${result.questions}. Mode: ${result.mode}.`,
            });
        } catch (error) {
            await steps.saved();

            if (this.closed) {
                return;
            }

            if (run.requeue) {
                await this.change(job.id, {
                    set: {
                        state: "waiting",
                        waitsFor: { code: "recording", text: ENGINE_WAIT_TEXT.recording },
                        startedAt: undefined,
                        progress: { done: 0, total, step: "Not started yet" },
                    },
                    line: "A recording started, so the engine stopped. It starts again when the recording ends.",
                });
                return;
            }

            const text = errorText(error);
            // A cancelled row is final, so this changes nothing after a cancel.
            await this.change(job.id, {
                set: { state: "failed", error: text, endedAt: this.now().toISOString() },
                line: `Failed: ${text}`,
            });
        }
    }

    /** Turns the run's events into the row's progress and the log, one save after the other. */
    private steps(id: string): { hear: (event: GuessEvent) => void; saved: () => Promise<void> } {
        const total = ENGINE_STEP_ORDER.length;
        let saves: Promise<unknown> = Promise.resolve();
        let done = 0;
        let linesAt = 0;
        const save = (change: JobChange) => {
            saves = saves
                .then(() => this.change(id, change))
                .catch((error: unknown) => log.warn({ error, job: id }, "a step of an engine job was not saved"));
        };

        return {
            hear: (event) => {
                if (event.kind === "step") {
                    done = ENGINE_STEP_ORDER.indexOf(event.step);
                    const step = ENGINE_STEPS[event.step];
                    save({ set: { progress: { done, total, step } }, line: `Step ${done + 1} of ${total}: ${step}.` });
                } else if (event.kind === "note") {
                    save({ line: event.text });
                } else if (event.kind === "lines") {
                    const now = Date.now();

                    if (now - linesAt >= LINES_EVERY_MS || event.done === event.total) {
                        linesAt = now;
                        const step = `${ENGINE_STEPS.match}, line ${event.done} of ${event.total}`;
                        save({ set: { progress: { done: ENGINE_STEP_ORDER.indexOf("match"), total, step } } });
                    }
                }
            },
            saved: async () => {
                await saves;
            },
        };
    }

    private async change(id: string, change: JobChange): Promise<EngineJob | undefined> {
        const job = await this.options.jobs.change(id, change);
        this.tell(job);
        return job;
    }

    /** One event per saved change, whoever saved it: the row as it is on disk, never the same one twice. */
    private tell(job: EngineJob | undefined): boolean {
        if (!job) {
            return false;
        }

        const text = SafeJSON.stringify(job, { strict: true });

        if (this.told.get(job.id) === text) {
            return false;
        }

        this.told.set(job.id, text);
        this.options.notify(job);
        return true;
    }

    private arm(ms: number): void {
        clearTimeout(this.timer);

        if (this.options.watch !== false && !this.closed) {
            this.timer = setTimeout(() => void this.wake(), ms);
        }
    }

    /** The jobs folder tells what other processes ask and cancel, the live folder that a recording started or ended. */
    private async listen(subscribe: WatcherOptions["subscribe"]): Promise<void> {
        const watch = async (dir: string, heard: (paths: string[]) => void) => {
            try {
                mkdirSync(dir, { recursive: true });
                this.subscriptions.push(
                    await createWatcher(dir, (events) => heard(events.map((event) => event.path)), {
                        debounceMs: WATCH_DEBOUNCE_MS,
                        ignorePatterns: [],
                        filter: (event) => event.path.endsWith(".json"),
                        ...(subscribe ? { subscribe } : {}),
                    })
                );
            } catch (error) {
                log.warn({ error, dir }, "a folder of the engine jobs is not watched; the timer looks instead");
            }
        };

        await watch(this.options.jobs.dir, (paths) => {
            const changed = paths.map((path) => this.tell(this.options.jobs.read(basename(path, ".json"))));

            if (changed.includes(true)) {
                void this.wake();
            }
        });
        await watch(liveRecordingsDir(), () => {
            if (this.run || this.options.jobs.list({ active: true }).length > 0) {
                void this.wake();
            }
        });
    }
}
