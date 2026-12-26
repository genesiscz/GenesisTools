import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { buildPidRecord, classifyPidRecord, type PidRecord } from "@genesiscz/utils/process/pidfile";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import {
    AUTOMATIC_TRIGGERS,
    type EngineJob,
    type EngineJobLine,
    type EngineJobTrigger,
    engineJobLineSchema,
    engineJobSchema,
    isActive,
    KEPT_VOICES_TRIGGERS,
    NOT_STARTED,
} from "./job";

const { log } = logger.scoped("meetings-engine-jobs");

/**
 * Who asked decides what a run may do: one for a better voice may always wait, one after answers hears nothing new, and
 * one somebody asked for never waits.
 */
function rank(trigger: EngineJobTrigger): number {
    if (KEPT_VOICES_TRIGGERS.has(trigger)) {
        return trigger === "voices" ? 0 : 1;
    }

    return AUTOMATIC_TRIGGERS.has(trigger) ? 2 : 3;
}

/** Finished jobs kept for `jobs list`; an active job is never dropped. */
const KEEP_FINISHED = 50;
const LOCK_WAIT_MS = 10_000;

export const CUT_OFF_TEXT = "The engine stopped before it finished, because its service ended. You can start it again.";
export const CUT_OFF_ONCE_TEXT =
    "The engine stopped before it finished, because its service ended. It starts again by itself, once.";
/** So often a job starts again after its service died. More would repeat a job that kills the service without an end. */
const CUT_OFF_RETRIES = 1;

const jobFileSchema = z.object({
    version: z.literal(1),
    job: engineJobSchema,
    log: z.array(engineJobLineSchema),
    /** The process that runs the job, so a reader sees that it died without asking the service. */
    runner: z
        .object({
            pid: z.number().int(),
            command: z.string().nullable(),
            startedAt: z.number().nullable(),
            writtenAt: z.number(),
        })
        .optional(),
});
type JobFile = z.output<typeof jobFileSchema>;

/** A command that writes the items of a meeting now, one file each in `writers/`. It counts only while its process lives. */
const writerSchema = z.object({ meeting: z.string(), runner: jobFileSchema.shape.runner.unwrap() });
export const WRITERS_FOLDER = "writers";

interface WriterNote {
    path: string;
    /** Absent when the note does not read. */
    meeting?: string;
    alive: boolean;
}

/** `<genesis-tools>/meetings-cache/jobs/`: one `<id>.json` per job, its row and its log in one file. */
export function engineJobsDir(): string {
    return toolDataDir("meetings-cache", "jobs");
}

export interface EngineJobStoreOptions {
    dir?: string;
    now?: () => Date;
    /** Whether the process that ran a job still runs it. */
    alive?: (runner: PidRecord) => boolean;
    /** Finished jobs kept (`KEEP_FINISHED`). */
    keep?: number;
    /** Names a new job; a test fixes it. */
    id?: () => string;
}

export interface JobChange {
    /** Changed keys; a key set to undefined goes away. */
    set?: Partial<EngineJob>;
    /** One line for the job's log. */
    line?: string;
}

function runnerAlive(runner: PidRecord): boolean {
    const { status } = classifyPidRecord(runner);
    return status === "live" || status === "unverified";
}

/**
 * The engine's queue on disk. Every process reads it without the service, and every change takes one lock, so a
 * request of the recorder, a cancel of the CLI and the service's own steps never lose each other. A finished job
 * never changes again. A read writes nothing: a running job whose process is gone reads as waiting the first time and as
 * failed after that (`CUT_OFF_RETRIES`), and the next change saves it so.
 */
export class EngineJobStore {
    readonly dir: string;
    private readonly now: () => Date;
    private readonly alive: (runner: PidRecord) => boolean;

    private readonly keep: number;
    private readonly newId: () => string;

    constructor(options: EngineJobStoreOptions = {}) {
        this.dir = options.dir ?? engineJobsDir();
        this.now = options.now ?? (() => new Date());
        this.alive = options.alive ?? runnerAlive;
        this.keep = options.keep ?? KEEP_FINISHED;
        this.newId = options.id ?? (() => `g${randomUUID().slice(0, 8)}`);
    }

    path(id: string): string {
        return join(this.dir, `${id}.json`);
    }

    /** Newest first. */
    list(filter: { meeting?: string; active?: boolean } = {}): EngineJob[] {
        return this.files()
            .map((file) => file.job)
            .filter(
                (job) =>
                    (!filter.meeting || job.meeting === filter.meeting) &&
                    (filter.active === undefined || isActive(job) === filter.active)
            );
    }

    read(id: string): EngineJob | undefined {
        return this.file(id)?.job;
    }

    /** The job a person means: its id, a unique start of it, or a meeting's newest job. */
    resolve(ref: string): EngineJob | undefined {
        const jobs = this.list();
        const exact = jobs.find((job) => job.id === ref) ?? jobs.find((job) => job.meeting === ref);

        if (exact) {
            return exact;
        }

        const starts = jobs.filter((job) => job.id.startsWith(ref));
        return starts.length === 1 ? starts[0] : undefined;
    }

    activeFor(meeting: string): EngineJob | undefined {
        return this.list({ meeting, active: true })[0];
    }

    log(id: string, after = 0): EngineJobLine[] {
        return (this.file(id)?.log ?? []).filter((line) => line.n > after);
    }

    /**
     * A second request for a meeting joins its active job. The job takes the stronger trigger (`rank`): one that a person
     * or an agent asks for is no longer automatic, and one after answers becomes a full run when a recording or a project
     * asks. `quietUntil` moves with each request that brings one, also on a job that runs: its owner sees it there.
     */
    async request(input: {
        meeting: string;
        project?: string;
        trigger: EngineJobTrigger;
        quietUntil?: string;
        onPower?: boolean;
        /** Why, in a sentence. It goes away when a stronger request takes the job over. */
        reason?: string;
    }): Promise<{ job: EngineJob; joined: boolean }> {
        return this.locked(() => {
            const active = this.activeFor(input.meeting);

            if (active) {
                const again = active.trigger === input.trigger && KEPT_VOICES_TRIGGERS.has(input.trigger);
                // One of many (`onPower`) makes a run after answers a full one, and leaves a job that waits by itself alone.
                const stronger =
                    rank(input.trigger) > rank(active.trigger) &&
                    !(input.onPower && !KEPT_VOICES_TRIGGERS.has(active.trigger));
                const onPower = input.onPower
                    ? stronger || active.onPower
                    : KEPT_VOICES_TRIGGERS.has(input.trigger) && active.onPower;
                const job = this.apply(active.id, {
                    set: {
                        ...(stronger ? { trigger: input.trigger } : {}),
                        ...(stronger || rank(input.trigger) === rank(active.trigger) ? { reason: input.reason } : {}),
                        ...(input.quietUntil ? { quietUntil: input.quietUntil } : {}),
                        // A request without it: somebody waits for the job now, or its meeting has a new recording.
                        ...(Boolean(onPower) === Boolean(active.onPower) ? {} : { onPower }),
                    },
                    // Forty answers of a round are one request, not forty lines.
                    ...(again ? {} : { line: `Asked for again by ${ASKED_BY[input.trigger]}. This job answers both.` }),
                });

                // Without one, the process that ran the job ended a moment ago for the second time and the job is failed now.
                if (job) {
                    return { job, joined: true };
                }
            }

            const at = this.now().toISOString();
            const job: EngineJob = {
                id: this.newId(),
                kind: "guess",
                meeting: input.meeting,
                ...(input.project ? { project: input.project } : {}),
                trigger: input.trigger,
                ...(input.reason ? { reason: input.reason } : {}),
                state: "waiting",
                progress: NOT_STARTED,
                queuedAt: at,
                ...(input.quietUntil ? { quietUntil: input.quietUntil } : {}),
                ...(input.onPower ? { onPower: true } : {}),
            };
            this.write({
                version: 1,
                job,
                log: [{ n: 1, at, text: input.reason ?? `Asked for by ${ASKED_BY[input.trigger]}.` }],
            });
            this.dropOld();
            log.info({ job: job.id, meeting: job.meeting, trigger: job.trigger }, "engine job added");
            return { job, joined: false };
        });
    }

    /**
     * Keeps the engine off a meeting while a command writes the items that a job writes too: `start` refuses the job
     * until `release`. Answers the running job instead when there is one. The check and the note share the lock of
     * `start`, so of a command and a job only one passes. Several commands can write at once; the record's own lock
     * orders them.
     */
    async holdOff(meeting: string): Promise<{ running: EngineJob } | { release: () => void }> {
        return this.locked(() => {
            const active = this.activeFor(meeting);

            if (active?.state === "running") {
                return { running: active };
            }

            const path = join(this.dir, WRITERS_FOLDER, `${randomUUID()}.json`);
            this.dropDeadWriters();
            atomicWriteFileSync(path, SafeJSON.stringify({ meeting, runner: buildPidRecord() }, { strict: true }));
            return {
                release: () => {
                    if (existsSync(path)) {
                        unlinkSync(path);
                    }
                },
            };
        });
    }

    /** Whether a command writes the items of the meeting now (`holdOff`). */
    heldOff(meeting: string): boolean {
        return this.writers().some((writer) => writer.alive && writer.meeting === meeting);
    }

    /** Sets an active job to running, unless a command holds it off. A finished or unknown job: undefined. */
    async start(id: string, change: JobChange): Promise<EngineJob | "held-off" | undefined> {
        return this.locked(() => {
            const meeting = this.read(id)?.meeting;
            return meeting !== undefined && this.heldOff(meeting)
                ? "held-off"
                : this.apply(id, { ...change, set: { ...change.set, state: "running" } });
        });
    }

    /** Changes an active job and answers it. A finished or unknown one stays as it is: undefined. */
    async change(id: string, change: JobChange): Promise<EngineJob | undefined> {
        return this.locked(() => this.apply(id, change));
    }

    /** Ends an active job as cancelled. A job that ended before answers as it is; an unknown id is undefined. */
    async cancel(id: string, text: string): Promise<EngineJob | undefined> {
        return (
            (await this.change(id, {
                set: { state: "cancelled", waitsFor: undefined, error: text, endedAt: this.now().toISOString() },
                line: text,
            })) ?? this.read(id)
        );
    }

    /** Saves every run whose process is gone as waiting again, or as failed, and answers them. */
    async settleCutOff(): Promise<EngineJob[]> {
        if (!existsSync(this.dir)) {
            return [];
        }

        return this.locked(() =>
            this.ids().flatMap((id) => {
                const raw = this.raw(id);
                const file = raw && this.settled(raw);

                if (!file || file === raw) {
                    return [];
                }

                this.write(file);
                return [file.job];
            })
        );
    }

    private async locked<T>(work: () => T): Promise<T> {
        return withFileLock(join(this.dir, "queue.lock"), async () => work(), LOCK_WAIT_MS);
    }

    private apply(id: string, change: JobChange): EngineJob | undefined {
        const raw = this.raw(id);
        const file = raw && this.settled(raw);

        if (!file) {
            return undefined;
        }

        if (!isActive(file.job)) {
            if (raw !== file) {
                this.write(file);
            }

            return undefined;
        }

        const job = engineJobSchema.parse({ ...file.job, ...change.set });
        const next: JobFile = {
            version: 1,
            job,
            log: change.line ? [...file.log, this.line(file.log, change.line)] : file.log,
            ...(job.state === "running" ? { runner: file.runner ?? buildPidRecord() } : {}),
        };
        this.write(next);
        return job;
    }

    private writers(): WriterNote[] {
        const dir = join(this.dir, WRITERS_FOLDER);
        const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")) : [];
        return names.flatMap((name): WriterNote[] => {
            const path = join(dir, name);

            try {
                const { meeting, runner } = writerSchema.parse(
                    SafeJSON.parse(readFileSync(path, "utf8"), { strict: true })
                );
                return [{ path, meeting, alive: this.alive(runner) }];
            } catch (error) {
                // Another process can end its command between the listing and the read.
                log.debug({ error, path }, "the note of a writing command does not read");
                return existsSync(path) ? [{ path, alive: false }] : [];
            }
        });
    }

    private dropDeadWriters(): void {
        for (const { path, alive } of this.writers()) {
            if (!alive && existsSync(path)) {
                unlinkSync(path);
            }
        }
    }

    private line(lines: readonly EngineJobLine[], text: string): EngineJobLine {
        return { n: (lines.at(-1)?.n ?? 0) + 1, at: this.now().toISOString(), text };
    }

    private write(file: JobFile): void {
        atomicWriteFileSync(this.path(file.job.id), `${SafeJSON.stringify(file, { strict: true }, 2)}\n`);
    }

    private ids(): string[] {
        return existsSync(this.dir)
            ? readdirSync(this.dir)
                  .filter((name) => name.endsWith(".json"))
                  .map((name) => name.slice(0, -".json".length))
            : [];
    }

    private files(): JobFile[] {
        return this.ids()
            .flatMap((id) => this.file(id) ?? [])
            .sort((a, b) => b.job.queuedAt.localeCompare(a.job.queuedAt) || b.job.id.localeCompare(a.job.id));
    }

    private file(id: string): JobFile | undefined {
        const raw = this.raw(id);
        return raw && this.settled(raw);
    }

    private raw(id: string): JobFile | undefined {
        if (!/^[\w-]+$/.test(id) || !existsSync(this.path(id))) {
            return undefined;
        }

        try {
            const parsed = jobFileSchema.safeParse(
                SafeJSON.parse(readFileSync(this.path(id), "utf8"), { strict: true })
            );

            if (parsed.success) {
                return parsed.data;
            }

            log.warn({ id, issues: parsed.error.issues }, "an engine job file has another shape; it is left out");
        } catch (error) {
            log.warn({ error, id }, "an engine job file does not read; it is left out");
        }

        return undefined;
    }

    /** The file as it is true now: a running job whose process is gone waits again, and the second time it has failed. */
    private settled(file: JobFile): JobFile {
        const { runner } = file;

        if (file.job.state !== "running" || (runner && this.alive(runner))) {
            return file;
        }

        const { startedAt, ...job } = file.job;
        const cutOff = (job.cutOff ?? 0) + 1;

        if (cutOff <= CUT_OFF_RETRIES) {
            return {
                version: 1,
                job: { ...job, cutOff, state: "waiting", progress: NOT_STARTED },
                log: [...file.log, this.line(file.log, CUT_OFF_ONCE_TEXT)],
            };
        }

        return {
            version: 1,
            job: {
                ...job,
                ...(startedAt ? { startedAt } : {}),
                cutOff,
                state: "failed",
                error: CUT_OFF_TEXT,
                endedAt: this.now().toISOString(),
            },
            log: [...file.log, this.line(file.log, CUT_OFF_TEXT)],
        };
    }

    private dropOld(): void {
        for (const job of this.list({ active: false }).slice(this.keep)) {
            unlinkSync(this.path(job.id));
        }
    }
}

export const ASKED_BY: Record<EngineJobTrigger, string> = {
    "recording-end": "the end of the recording",
    "project-set": "the project the meeting got",
    answers: "the new answers about who speaks",
    voices: "a changed voice in another meeting",
    person: "a person",
    agent: "an agent",
};
