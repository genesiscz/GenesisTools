import { mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SerialLane } from "@genesiscz/utils/async";
import { createWatcher, type WatcherOptions, type WatcherSubscription } from "@genesiscz/utils/fs/watcher";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { liveRecordingsDir } from "@genesiscz/utils/screen-recorder/live";
import { ANSWER_LOG_FILE, roundRunning } from "../answer-log";
import { type ExecuteGuess, type ExecuteVoicePlan, executeGuess, executeVoicePlan } from "../engine-jobs/execute";
import type { GuessEvent } from "../engine-jobs/guess";
import {
    ENGINE_STEP_ORDER,
    ENGINE_STEPS,
    ENGINE_WAIT_TEXT,
    type EngineJob,
    type EngineJobTrigger,
    type EngineWaitCode,
    isActive,
    KEPT_VOICES_TRIGGERS,
    NOT_STARTED,
    quietMs,
    WAITS_OF_ALL,
} from "../engine-jobs/job";
import { type EngineJobFacts, jobReadiness, roundReady } from "../engine-jobs/readiness";
import { endAnswerWait, requestEngineJob } from "../engine-jobs/request";
import { type EngineJobStore, type JobChange, WRITERS_FOLDER } from "../engine-jobs/store";
import { roundQuietMs, type VoiceRound, VoiceRounds } from "../engine-jobs/voice-round";
import { errorText } from "../shared";

const { log } = logger.scoped("meetings-engine-jobs");

const changeOf = ({ revision, last }: VoiceRound) => `${revision ?? ""} ${last}`;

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
    /** The directory of the owning service, so a run reads the open-window mark that this service writes. */
    serviceDir?: string;
    /** The changes of voice samples that the other meetings have not heard of yet. */
    rounds?: VoiceRounds;
    plan?: ExecuteVoicePlan;
    now?: () => Date;
    /** False: no timer and no folder watch; a test calls `wake` itself. */
    watch?: false | { subscribe?: WatcherOptions["subscribe"] };
}

interface Run {
    id: string;
    controller: AbortController;
    trigger: EngineJobTrigger;
    /** The last answer the run knew when it started. */
    quietUntil?: string;
    /** Why the job goes back to the queue instead of ending: a recording started, or the run is out of date. */
    requeue?: { code?: EngineWaitCode; line: string };
    /** The start could not be saved: the row still waits, and trying it again at once would fail the same way. */
    unsaved?: boolean;
}

/**
 * Runs the engine's queue, one job at a time, in the one service of a home. The queue itself is on disk
 * (`EngineJobStore`), so another process adds and cancels jobs by writing there; this class hears the folder, decides
 * what each waiting job waits for, and says it in the row. A recording that starts during a run stops the run and puts
 * the job back: a paused process would keep its memory and its workers, a stopped one costs the recording nothing.
 */
export class MeetingEngineJobs {
    private run?: Run;
    /** The look for meetings that changed voices reach. It takes seconds and holds the lane like a run. */
    private planning?: AbortController;
    /** The last change of the round it looked at (`changeOf`), so a round that cannot be closed is not looked at in a circle. */
    private lookedAt?: string;
    /** The end of a look that could not be saved. Every later look tries it again, so the jobs behind it go on. */
    private unclosed?: () => Promise<void>;
    private readonly rounds: VoiceRounds;
    private looking?: Promise<void>;
    private again = false;
    private timer?: ReturnType<typeof setTimeout>;
    private closed = false;
    /** A folder of the jobs has no watcher, so a change there is seen only by looking. */
    private unwatched = false;
    private holdUntil = 0;
    private readonly told = new Map<string, string>();
    private readonly subscriptions: WatcherSubscription[] = [];

    constructor(private readonly options: MeetingEngineJobsOptions) {
        this.rounds = options.rounds ?? new VoiceRounds();
    }

    /** A run is going on: the service must not exit, not even for changed code. */
    get busy(): boolean {
        return this.run !== undefined || this.planning !== undefined;
    }

    /** Whether the service stays for these jobs. A job that waits for hours does not keep it (see ADR 0087). */
    get holds(): boolean {
        return this.busy || this.now().getTime() < this.holdUntil;
    }

    /** Puts a run that a dead service left back into the queue, once, then takes up the waiting jobs. */
    async start(): Promise<void> {
        for (const job of await this.options.jobs.settleCutOff()) {
            log.warn(
                { job: job.id, meeting: job.meeting, cutOff: job.cutOff, state: job.state },
                "the service of an engine run died; the run waits again, or it failed"
            );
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
        this.planning?.abort(new Error("The meetings service stopped."));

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
        while (this.looking || this.busy) {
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
        if (!this.planning) {
            await this.closeRound();
        }

        const active = jobs.list({ active: true }).reverse();
        const round = this.rounds.open();
        await this.checkRun();
        const { others = [], voices = [] } = Object.groupBy(
            active.filter((job) => job.id !== this.run?.id && job.state !== "running"),
            (job) => (job.trigger === "voices" ? "voices" : "others")
        );
        // Every other job goes first, whoever came first: nobody waits for a run in a meeting that nobody opened.
        const waiting = [...others, ...voices];
        const askedAt = (job: EngineJob) => Date.parse(job.quietUntil ?? job.queuedAt);
        this.holdUntil = Math.max(
            0,
            ...waiting.map((job) => askedAt(job) + HOLD_WAITING_MS),
            ...(round ? [Date.parse(round.last) + HOLD_WAITING_MS] : [])
        );

        if (waiting.length > 0 || round) {
            const config = await this.options.config();

            // Seventy meetings started at once are one queue behind the others: the first job that can go on has the turn,
            // and the ones after it are not looked at. The runs for a changed voice come after it, because a full run of
            // the queue uses the new voice anyway.
            const batch = others.filter((job) => job.onPower);
            let allWait = false;

            for (const job of [...others.filter((job) => !job.onPower), ...batch, ...voices]) {
                if (job.onPower && (allWait || this.run || this.options.lane.busy)) {
                    await this.waits(job, "other-job");
                    continue;
                }

                const now = this.now();
                const ready = await jobReadiness({ job, store, config, facts, now, voicesChanging: !!round });

                if (this.closed) {
                    return;
                }

                if (ready.kind === "cancel") {
                    this.tell(await jobs.cancel(job.id, ready.text));
                } else if (ready.kind === "wait") {
                    allWait ||= job.onPower === true && WAITS_OF_ALL.has(ready.code);
                    await this.waits(job, ready.code);
                } else if (jobs.heldOff(job.meeting)) {
                    await this.waits(job, "other-job");
                } else if (this.run || this.options.lane.busy) {
                    this.yieldTo(job);
                    await this.waits(job, "other-job");
                } else {
                    this.begin(job);
                }
            }

            if (
                round &&
                changeOf(round) !== this.lookedAt &&
                !this.busy &&
                !this.options.lane.busy &&
                (await roundReady({ round, config, facts, now: this.now() })) &&
                !this.closed
            ) {
                this.planRound(round);
            }
        }

        if (this.run) {
            this.arm(LOOK_RUNNING_MS);
        } else if (waiting.length > 0 || round) {
            const now = this.now();
            const quiet = [...waiting.map((job) => quietMs(job, now)), round ? roundQuietMs(round, now) : 0];
            this.arm(Math.min(LOOK_WAITING_MS, ...quiet.filter((ms) => ms > 0)));
        } else if (this.unwatched) {
            this.arm(LOOK_WAITING_MS);
        }
    }

    /** A run for a changed voice stops for a job that somebody waits for. It wrote nothing yet. */
    private yieldTo(job: EngineJob): void {
        const { run } = this;

        if (run?.trigger === "voices" && job.trigger !== "voices" && !run.controller.signal.aborted) {
            run.requeue = {
                code: "other-job",
                line: "Another meeting goes first, so the engine stopped. It starts again after that.",
            };
            run.controller.abort(new Error(run.requeue.line));
        }
    }

    /**
     * The voices were quiet for long enough: asks for a run in each meeting where they change a name (ADR 0123). A look
     * that fails ends the round and is not repeated. What it missed is still in the next one, because only a look that
     * worked saves the samples it saw. A round that cannot be saved as ended is closed by a later look.
     */
    private planRound(round: VoiceRound): void {
        const planning = new AbortController();
        this.planning = planning;
        this.lookedAt = changeOf(round);
        void this.options.lane
            .run(async () => {
                const queued = new Set<string>();
                try {
                    const plan = await (this.options.plan ?? executeVoicePlan)({ signal: planning.signal });

                    for (const { meeting, reason } of plan.meetings) {
                        const { store, jobs } = this.options;
                        this.tell(
                            (await requestEngineJob({ store, meeting, trigger: "voices", reason, jobs, launch: false }))
                                .job
                        );
                        queued.add(meeting);
                    }

                    this.unclosed = () => this.rounds.close(round, plan.usable, { unread: plan.unread ?? [] });
                } catch (error) {
                    if (!this.closed) {
                        log.warn(
                            { error },
                            "the meetings of a changed voice were not found; the next round looks again"
                        );
                        const unqueued = (round.emptied ?? []).filter((meeting) => !queued.has(meeting));
                        this.unclosed = () => this.rounds.close(round, undefined, { unqueued });
                    }
                }

                await this.closeRound();
            })
            .catch((error: unknown) => log.warn({ error }, "a round of changed voices could not end"))
            .finally(() => {
                this.planning = undefined;
                void this.wake();
            });
    }

    private async closeRound(): Promise<void> {
        const close = this.unclosed;

        if (!close) {
            return;
        }

        try {
            await close();
            this.unclosed = undefined;
        } catch (error) {
            log.warn({ error }, "a round of changed voices could not end; the next look tries again");
        }
    }

    /** The last Meetings window closed: the waits after answers end, except in a meeting where a round still runs. */
    async endAnswerWaits(): Promise<void> {
        if (this.closed) {
            return;
        }

        const { jobs, store } = this.options;

        for (const job of jobs.list({ active: true })) {
            if (!roundRunning(join(store.folder(job.meeting), ANSWER_LOG_FILE))) {
                await endAnswerWait(job.meeting, { jobs, launch: false });
            }
        }

        await this.wake();
    }

    /** Why a run on the kept voices has to start again: a newer answer, or somebody asked for the full run meanwhile. */
    private overtaken(run: Run): Run["requeue"] {
        const job = KEPT_VOICES_TRIGGERS.has(run.trigger) ? this.options.jobs.read(run.id) : undefined;

        if (job?.state !== "running") {
            return undefined;
        }

        if (job.trigger !== run.trigger && job.trigger !== "answers") {
            return { line: "A full run was asked for meanwhile, so the engine starts again." };
        }

        return job.quietUntil === run.quietUntil
            ? undefined
            : { code: "answers", line: "A new answer came, so the engine stopped. It starts again when they stop." };
    }

    /** The run whose job somebody cancelled stops, and so does one that a recording or a newer answer overtook. */
    private async checkRun(): Promise<void> {
        const { run } = this;

        if (!run || run.controller.signal.aborted) {
            return;
        }

        const state = this.options.jobs.read(run.id)?.state;

        if (state === undefined || state === "cancelled") {
            run.controller.abort(new Error("The job was cancelled."));
        } else if (state === "running") {
            run.requeue = (await this.options.facts.recording())
                ? {
                      code: "recording",
                      line: "A recording started, so the engine stopped. It starts again when the recording ends.",
                  }
                : this.overtaken(run);

            if (run.requeue) {
                run.controller.abort(new Error(run.requeue.line));
            }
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
        const run: Run = {
            id: job.id,
            controller: new AbortController(),
            trigger: job.trigger,
            ...(job.quietUntil ? { quietUntil: job.quietUntil } : {}),
        };
        this.run = run;
        void this.options.lane
            .run(async () => {
                await this.work(job, run);
                await this.followAnswers(job, run);
            })
            .catch((error: unknown) =>
                log.warn({ error, job: job.id }, "an engine job could not save its start or its end")
            )
            .finally(() => {
                this.run = undefined;

                if (run.unsaved) {
                    this.arm(LOOK_WAITING_MS);
                } else {
                    void this.wake();
                }
            });
    }

    /**
     * Answers that joined a run somebody else asked for: it plans again after an edit, but it may have ended just before
     * the last one, or given up. One run after the answers makes sure that each of them counts.
     */
    private async followAnswers(job: EngineJob, run: Run): Promise<void> {
        const ended = this.options.jobs.read(job.id);

        if (
            this.closed ||
            KEPT_VOICES_TRIGGERS.has(run.trigger) ||
            !ended ||
            isActive(ended) ||
            ended.state === "cancelled"
        ) {
            return;
        }

        if (ended.quietUntil && ended.quietUntil !== run.quietUntil) {
            await requestEngineJob({
                store: this.options.store,
                meeting: job.meeting,
                trigger: "answers",
                quietUntil: ended.quietUntil,
                jobs: this.options.jobs,
                launch: false,
            });
        }
    }

    private async work(job: EngineJob, run: Run): Promise<void> {
        const total = ENGINE_STEP_ORDER.length;
        let started: Awaited<ReturnType<EngineJobStore["start"]>>;

        try {
            started = await this.options.jobs.start(job.id, {
                set: {
                    waitsFor: undefined,
                    startedAt: this.now().toISOString(),
                    progress: { done: 0, total, step: ENGINE_STEPS.read },
                },
                line: "The engine starts.",
            });
        } catch (error) {
            run.unsaved = true;
            throw error;
        }

        if (started === "held-off") {
            await this.waits(job, "other-job");
            return;
        }

        if (!started) {
            return;
        }

        this.tell(started);

        const steps = this.steps(job.id);

        try {
            const result = await (this.options.execute ?? executeGuess)({
                meeting: job.meeting,
                trigger: job.trigger,
                signal: run.controller.signal,
                tell: steps.hear,
                serviceDir: this.options.serviceDir,
            });
            await steps.saved();
            run.requeue = this.overtaken(run);

            if (run.requeue) {
                await this.putBack(job, run.requeue);
                return;
            }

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
                await this.putBack(job, run.requeue);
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

    private async putBack(job: EngineJob, { code, line }: NonNullable<Run["requeue"]>): Promise<void> {
        await this.change(job.id, {
            set: {
                state: code === "other-job" ? "queued" : "waiting",
                waitsFor: code && { code, text: ENGINE_WAIT_TEXT[code] },
                startedAt: undefined,
                progress: NOT_STARTED,
            },
            line,
        });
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
                } else if (event.kind === "words") {
                    const now = Date.now();

                    if (now - linesAt >= LINES_EVERY_MS || event.done >= event.total) {
                        linesAt = now;
                        const minutes = (sec: number) => Math.ceil(sec / 60);
                        const step = `Writing our own recording down, minute ${minutes(event.done)} of ${minutes(event.total)}`;
                        save({ set: { progress: { done: 0, total, step } } });
                    }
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
                this.unwatched = true;
                log.warn({ error, dir }, "a folder of the engine jobs is not watched; the timer looks instead");
            }
        };

        await watch(this.options.jobs.dir, (paths) => {
            const changed = paths.map((path) => this.tell(this.options.jobs.read(basename(path, ".json"))));
            // A command that writes a meeting began or ended (`holdOff`).
            const writer = paths.some((path) => basename(dirname(path)) === WRITERS_FOLDER);

            if (changed.includes(true) || writer) {
                void this.wake();
            }
        });
        await watch(this.rounds.dir, () => void this.wake());
        await watch(liveRecordingsDir(), () => {
            if (this.busy || this.rounds.open() || this.options.jobs.list({ active: true }).length > 0) {
                void this.wake();
            }
        });
    }
}
