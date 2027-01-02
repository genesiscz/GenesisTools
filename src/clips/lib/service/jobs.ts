import { logger } from "@genesiscz/utils/logger";
import { endPrograms, withoutScope } from "@genesiscz/utils/process/child-scope";
import type { z } from "zod";
import type { Actor } from "../decision";
import { isDiskFull, waitsForRoom } from "../disk-full";
import type { Wait } from "./areas/job/protocol";
import { jobFailed } from "./failed-words";
import { isOnItsWay, JobDesk, type Live } from "./job-desk";
import { afterStopOf, askOf, JOB_RULES, keyOf, mayRun } from "./job-rules";
import { HeldError, type JobContext, type JobRunner, JobRunners } from "./job-runners";
import { ASK_AGAIN, isOpen, type SavedJob, type JobRequest as SavedRequest } from "./job-store";
import type { Job, JobKind } from "./protocol";
import { type Ask, isStuck, type Lane, makesRoom, nextTurns } from "./queue-rules";

const { log } = logger.scoped("clips-service");

/** While something waits, the queue looks again after so long: the night begins, the network comes back. */
const LOOK_AGAIN_MS = 15_000;
const ROOM_AGAIN_MS = 10_000;
/** A share is written to the disk at most this often; the window hears each one. */
const WRITE_EVERY_MS = 2_000;
const STUCK = "Nothing moved for 30 minutes, so it was stopped to let the others go on.";
const MAY_BE_OUT = "The site may have the post already. Look there.";

export interface JobRequest extends Partial<Omit<SavedRequest, "kind" | "label" | "target" | "by">> {
    kind: JobKind;
    label: string;
    target: Job["target"];
    /** Who asked, read from the process behind the call. There is no usual one: "a person" was once a guess, and agents had it. */
    by: Actor;
    /**
     * Only for what a person clicked and what holds a secret. It lives in this process and is on no disk, so nothing can
     * start it a second time. Every other kind has a runner (`handle`) and saved params.
     */
    run?: JobRunner;
}

/** A run that waits for the lane of its next step. */
interface Turn {
    live: Live;
    lane: Lane;
    start: () => void;
}

/**
 * All long work of the app, one file for each job. The rules (queue-rules.ts) say who runs; this class starts it, writes
 * down how far it is, and goes on with what an ended service left behind.
 */
export class JobQueue extends JobDesk {
    private readonly runners = new JobRunners();
    private readonly turns: Turn[] = [];
    /** What this service was asked for by a call, and not by a file. */
    private readonly mine = new Set<string>();
    private readonly taken: Record<Lane, number> = { heavy: 0, net: 0, wait: 0 };
    private state: "new" | "open" | "ending" | "ended" = "new";
    private looking = false;
    private lookAgain = false;
    private timer: ReturnType<typeof setTimeout> | undefined;

    /**
     * Waits for the end of a job. It comes back early when the job waits for more than its turn, such as Go on: then the
     * answer says why, and nobody stands before an empty page.
     */
    settled(id: string, signal: AbortSignal): Promise<{ job: Job | null; wait: Wait | null }> {
        return new Promise((resolve, reject) => {
            const look = () => {
                const saved = this.saved().find(({ job }) => job.id === id);
                const wait = this.waitOf(id);

                if (!saved || !isOpen(saved) || (wait && wait.code !== "turn")) {
                    stop();
                    resolve({ job: saved?.job ?? null, wait: saved && isOpen(saved) ? wait : null });
                }
            };
            const leave = () => {
                stop();
                reject(signal.reason);
            };
            const stop = () => {
                this.told.delete(look);
                signal.removeEventListener("abort", leave);
            };
            this.told.add(look);
            signal.addEventListener("abort", leave, { once: true });
            look();
        });
    }

    /** What does a kind of job. The params come from a file, so they are checked before each run. */
    handle<S extends z.ZodType>(
        kind: JobKind,
        schema: S,
        run: (params: z.infer<S>, context: JobContext) => Promise<Job["result"]>
    ): void {
        this.runners.set(kind, (params, context) => run(schema.parse(params), context));
    }

    /** The first thing of a new service: what an ended one left is put right, and the queue goes on. */
    open(): void {
        // A service that was ended in the middle of a stop wrote "waits" already, and its renderer went on.
        for (const { job, children } of this.parts.store.leftBehind()) {
            const ended = endPrograms(children);

            if (ended > 0) {
                log.warn({ job: job.id, kind: job.kind, ended }, "ended the programs that a dead service left running");
            }
        }

        for (const saved of this.parts.store.recover(afterStopOf)) {
            const ended = endPrograms(saved.children);
            log.info(
                { job: saved.job.id, kind: saved.job.kind, now: saved.job.state, ended },
                "a job of a dead service"
            );
            this.parts.clean?.(saved);
        }

        this.state = "open";
        this.look();
    }

    add({ run, key, params = {}, by, ...request }: JobRequest): Job {
        const { store } = this.parts;

        if (afterStopOf({ job: request, params }) === "ask") {
            // A file with the same key must not take the place of the click that comes in now.
            this.endStale(Date.now());
        }

        const known = new Set(store.list().map(({ job }) => job.id));
        const idle = request.idle ?? JOB_RULES[request.kind].idle ?? false;
        const saved = store.add({ ...request, idle, params, by, key: key ?? keyOf(request) });
        const { id } = saved.job;

        if (!known.has(id)) {
            this.mine.add(id);

            if (run) {
                this.runners.keep(id, run);
            }

            this.publish(saved.job);
        }

        this.look();
        return this.live.get(id)?.saved.job ?? saved.job;
    }

    cancel(id: string): Job | undefined {
        const live = this.live.get(id);

        if (live && isOnItsWay(live)) {
            // As with "Stop all": cutting it would only lose the answer of the site. He reads that the post may be out.
            live.saved = { ...live.saved, job: { ...live.saved.job, message: MAY_BE_OUT } };
            this.publish(live.saved.job);
            return live.saved.job;
        }

        if (live) {
            live.stop = "cancel";
            live.saved = { ...live.saved, job: { ...live.saved.job, message: "Cancelling" } };
            this.publish(live.saved.job);
            live.abort.abort();
            return live.saved.job;
        }

        const ended = this.end(id, "cancelled", "Cancelled before it started");
        return ended ?? this.parts.store.read(id)?.job;
    }

    /**
     * A job that a Cancel still stops is open until its work ends. It gives up its key here, so that asking again makes a
     * new job and does not answer with the one that is going away.
     */
    letGo(key: string): void {
        for (const live of this.live.values()) {
            if (live.stop === "cancel" && live.saved.key === key) {
                this.write(live, { key: `${key}:cancelled:${live.saved.job.id}` });
            }
        }
    }

    /** Somebody wants it now: before all others, and no hour of the night holds it. The app's own job becomes his. */
    first(id: string, who: Actor): Job | undefined {
        const change = ({ by }: SavedJob): Partial<SavedJob> => ({
            first: true,
            idle: false,
            notBefore: null,
            by: by.kind === "app" ? who : by,
        });
        const saved = this.parts.store.change(id, change);
        const live = this.live.get(id);

        if (live && saved) {
            live.saved = { ...live.saved, ...change(saved) };
        }

        this.look();
        return saved?.job;
    }

    /** Starts a job again that failed or was stopped. Undefined: it is open, or it needs a new click of its own. */
    again(id: string, by: Actor): Job | undefined {
        const saved = this.parts.store.read(id);

        if (!saved || isOpen(saved) || saved.job.state === "done" || afterStopOf(saved) === "ask") {
            return undefined;
        }

        const { job, key, params, needsMb, account, dueAt } = saved;
        const { kind, label, target } = job;
        return this.add({ kind, label, target, key, params, needsMb, account, dueAt, by });
    }

    /**
     * One step of a run that is one job. It waits for the lane of the step, so a preview that somebody waits for runs
     * between two steps and never waits for eight clips.
     */
    async turn<T>(
        id: string,
        {
            lane,
            step,
            target,
            label,
        }: { lane: Lane; step: NonNullable<SavedJob["step"]>; target: Job["target"]; label?: string },
        work: () => Promise<T>
    ): Promise<T> {
        const live = this.live.get(id);

        if (!live) {
            throw new Error(`The job ${id} does not run here`);
        }

        const { signal } = live.abort;
        const { job } = live.saved;
        this.write(live, {
            step,
            job: { ...job, target, label: label ?? job.label, message: step.text, progress: null },
        });

        if (this.state === "ending") {
            this.giveBack(live);
        }

        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
            const turn: Turn = { live, lane, start: resolve };
            const leave = () => {
                const at = this.turns.indexOf(turn);

                if (at >= 0) {
                    this.turns.splice(at, 1);
                    reject(signal.reason);
                }
            };
            signal.addEventListener("abort", leave, { once: true });
            this.turns.push(turn);
            this.look();
        });

        try {
            const answer = await work();
            // Whatever ended its service before, it got past it.
            this.write(live, { stops: 0, movedAt: new Date().toISOString() });
            return answer;
        } finally {
            this.taken[lane] -= 1;
            this.look();
        }
    }

    /**
     * The code of the service is old: the steps that run end, nothing new starts, and the next service goes on. Then
     * `busy` is false.
     */
    finishSteps(): void {
        if (this.state !== "open") {
            return;
        }

        this.state = "ending";

        for (const { live } of [...this.turns]) {
            this.giveBack(live);
        }
    }

    /** The service ends now. Written at once, because the process is gone a moment later. */
    close(): void {
        this.state = "ended";
        clearTimeout(this.timer);

        for (const live of this.live.values()) {
            this.giveBack(live);
        }
    }

    /** Stops a running job, and it waits on the disk for the next service. This counts as no failure. */
    private giveBack(live: Live): void {
        if (live.stop) {
            return;
        }

        const { job } = live.saved;
        const isOver = afterStopOf(live.saved) === "ask";
        live.stop = "service";
        this.parts.store.change(job.id, () => ({
            job: { ...job, progress: null, state: isOver ? "failed" : "queued", message: isOver ? ASK_AGAIN : null },
        }));
        live.abort.abort();
    }

    /** Looks who can start. Called after each change, and again after a while when something waits. */
    look(): void {
        if (this.state !== "open") {
            return;
        }

        if (this.looking) {
            this.lookAgain = true;
            return;
        }

        this.looking = true;
        // A job that ends asks for the next look, and neither the look nor what it starts belongs to that job.
        void withoutScope(() => this.lookNow())
            .catch((error) => {
                log.warn({ error }, "the queue could not look at the jobs");
                this.lookIn(LOOK_AGAIN_MS);
            })
            .finally(() => {
                this.looking = false;

                if (this.lookAgain) {
                    this.lookAgain = false;
                    this.look();
                }
            });
    }

    private async lookNow(): Promise<void> {
        const facts = await this.parts.mac();

        if (this.state !== "open") {
            return;
        }

        const mac = { ...facts, paused: this.pause ?? facts.paused };
        const { store, siteOf } = this.parts;
        // A service that starts while all work is stopped finds an old stop, which no call of a page asked for.
        const wasPaused = this.seen?.paused ?? mac.paused;
        this.seen = mac;

        // Also when somebody stopped it from outside: a command, an agent, another window.
        if (mac.paused && !wasPaused) {
            this.stopAll();
        } else if (mac.paused) {
            // What he asks a page for afterwards is his own wish, and it stays. Only the jobs wait for Go on.
            this.stopJobs();
        }

        store.flush();
        this.endStale(mac.at);
        const all = store.list();
        const queued = all
            .filter(({ job }) => job.state === "queued" && !this.live.has(job.id))
            .map((saved) => askOf(saved, siteOf?.(saved) ?? null));
        const turns = new Map(
            this.turns.map((turn): [Ask, Turn] => [{ saved: turn.live.saved, lane: turn.lane }, turn])
        );
        const asks = [...queued, ...turns.keys()];
        const { start, waits } = nextTurns(asks, this.taken, mac, all);
        this.nowWaits(waits);

        for (const ask of start) {
            const turn = turns.get(ask);

            if (turn) {
                this.turns.splice(this.turns.indexOf(turn), 1);
                this.taken[ask.lane] += 1;
                turn.start();
            } else {
                void this.run(ask);
            }
        }

        const room = makesRoom(
            asks,
            waits,
            [...this.live.values()].map(({ ask, saved }) => ({ ...ask, saved }))
        );
        const giver = room && this.live.get(room.saved.job.id);

        if (giver && !giver.stop) {
            giver.stop = "room";
            giver.abort.abort();
        }

        clearTimeout(this.timer);

        if (waits.size > 0 || this.live.size > 0 || !store.flush()) {
            const times = [...waits.values()].flatMap(({ until }) => (until ? [Date.parse(until) - mac.at] : []));
            this.lookIn(Math.min(LOOK_AGAIN_MS, ...times.filter((ms) => ms > 0)));
        }
    }

    /** For a program that is not the service: why each job waits. Nothing starts here and nothing is written. */
    async lookOnly(): Promise<void> {
        const { store, siteOf } = this.parts;
        const mac = await this.parts.mac();
        const all = store.list();
        const queued = all.filter(({ job }) => job.state === "queued");
        const asks = queued.map((saved) => askOf(saved, siteOf?.(saved) ?? null));
        this.seen = mac;
        this.waits = nextTurns(asks, this.taken, mac, all).waits;
    }

    private lookIn(ms: number): void {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.look(), ms + 50);
        this.timer.unref();
    }

    /** Files that nobody may start here, and the app's own jobs in which nothing moves any more. */
    private endStale(at: number): void {
        for (const saved of this.parts.store.list().filter(({ job }) => job.state === "queued")) {
            if (!mayRun(saved, this.mine)) {
                this.end(saved.job.id, "failed", ASK_AGAIN);
            }
        }

        for (const live of this.live.values()) {
            const isWaiting = this.turns.some((turn) => turn.live === live);

            if (!live.stop && !isWaiting && isStuck(live.saved, at)) {
                live.stop = "stuck";
                live.abort.abort();
            }
        }
    }

    private async run(ask: Ask): Promise<void> {
        const { id, kind } = ask.saved.job;
        const saved = this.claimed(ask.saved);

        if (!saved) {
            return;
        }

        const live: Live = {
            saved,
            ask: { ...ask, saved },
            abort: new AbortController(),
            stop: null,
            wroteAt: Date.now(),
        };
        this.live.set(id, live);
        this.taken[ask.lane] += ask.holdsNoLane ? 0 : 1;
        this.publish(saved.job);

        try {
            const result = await this.register.run(
                {
                    what: null,
                    signal: live.abort.signal,
                    onProgram: (pid) => this.parts.store.addChild(id, pid),
                    goesOn: () => isOnItsWay(live),
                },
                () => this.work(live)
            );

            // What is done is done, also when it was asked to make room a moment before. Only a person's Cancel counts more.
            if (live.stop === "cancel") {
                live.abort.signal.throwIfAborted();
            }

            this.end(id, "done", null, { job: { ...live.saved.job, result, progress: 1 } });
        } catch (error) {
            this.failed(live, error);
        } finally {
            this.live.delete(id);

            // What he clicked goes on after Go on, so the click stays known until the job is over.
            if (live.stop !== "all") {
                this.runners.forget(id);
            }

            this.taken[ask.lane] -= ask.holdsNoLane ? 0 : 1;
            log.debug({ job: id, kind }, "a clips job ended here");
            this.look();
        }
    }

    /** Null on a full disk: a start that nobody can write down would be made twice, so the job waits for room. */
    private claimed(saved: SavedJob): SavedJob | null {
        try {
            return this.parts.store.claim(saved.job.id) ?? null;
        } catch (error) {
            if (!isDiskFull(error)) {
                throw error;
            }

            this.waitForRoom(saved);
            return null;
        }
    }

    private waitForRoom({ job }: SavedJob): void {
        const until = new Date(Date.now() + (this.parts.roomAgainMs ?? ROOM_AGAIN_MS)).toISOString();
        this.waitAgain(job.id, { held: { code: "disk", say: waitsForRoom(job.label), until } });
        this.look();
    }

    private work(live: Live): Promise<Job["result"]> {
        const { job, params } = live.saved;
        const context: JobContext = {
            id: job.id,
            by: live.saved.by,
            signal: live.abort.signal,
            progress: (fraction, message) => {
                const progress = fraction === null ? null : Math.min(1, Math.max(0, fraction));
                const next = { ...live.saved.job, progress, message: message ?? live.saved.job.message };
                const movedAt = new Date().toISOString();

                if (Date.now() - live.wroteAt >= WRITE_EVERY_MS) {
                    this.write(live, { job: next, movedAt });
                    return;
                }

                live.saved = { ...live.saved, job: next, movedAt };
                this.publish(next);
            },
        };
        return this.runners.run(job, params, context);
    }

    private failed(live: Live, error: unknown): void {
        const { saved, stop } = live;
        const { id, kind } = saved.job;

        if (stop === "service") {
            // `close` has written what becomes of it.
            return;
        }

        if (stop === "cancel") {
            this.end(id, "cancelled", "Cancelled");
            return;
        }

        if (stop === "stuck") {
            this.end(id, "failed", isOnItsWay(live) ? `${STUCK} ${MAY_BE_OUT}` : STUCK);
            return;
        }

        if (stop === "all") {
            this.waitAgain(id, {});
            return;
        }

        if (stop === "room") {
            this.waitAgain(id, { stepsBack: saved.stepsBack + 1 });
            return;
        }

        if (error instanceof HeldError) {
            this.waitAgain(id, { held: { code: "account", say: error.message, until: error.until.toISOString() } });
            return;
        }

        // He clicked once for a post and once for a transcription, so those say that they failed.
        if (isDiskFull(error) && afterStopOf(saved) !== "ask") {
            log.warn({ error, job: id, kind }, "the disk is full, so a clips job waits for room");
            this.waitForRoom(saved);
            return;
        }

        log.warn({ error, job: id, kind }, "a clips job failed");
        const { say, details } = jobFailed(kind, error);
        this.end(id, "failed", say, { detail: details, job: { ...saved.job, details } });
    }

    private waitAgain(id: string, change: Partial<SavedJob>): void {
        const saved = this.parts.store.change(id, ({ job }) => ({
            ...change,
            job: { ...job, state: "queued", progress: null, message: null },
        }));

        if (saved) {
            this.publish(saved.job);
        }
    }
}
