import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { buildPidRecord, classifyPidRecord, type PidRecord } from "@genesiscz/utils/process/pidfile";
import { z } from "zod";
import { actorSchema } from "../decision";
import { isDiskFull } from "../disk-full";
import { readEach, readJsonFile, underLock, writeJsonFile } from "../json-file";
import { stepSchema, waitSchema } from "./areas/job/protocol";
import { jobSchema } from "./protocol";

/** A process, so that a number that was given to another program is not taken for it. */
const pidSchema = z.object({
    pid: z.number().int(),
    command: z.string().nullable(),
    startedAt: z.number().nullable(),
    writtenAt: z.number(),
});

/** jobs/<id>.json. The row "job" is the one of the protocol, so an older window reads it as before. */
export const savedJobSchema = z.object({
    version: z.literal(1),
    job: jobSchema,
    /** An open job with the same key is the same job. */
    key: z.string(),
    /** What the runner of the kind gets. A function cannot be saved. */
    params: z.record(z.string(), z.unknown()),
    by: actorSchema,
    /** A person put it first, or looks at an empty picture. */
    first: z.boolean(),
    /** Behind all others, and it makes room when a person waits for something: the export after Keep, more of a clip. */
    idle: z.boolean(),
    /** How often it made room. After twice it stays, so that it ends some time. */
    stepsBack: z.number().int().nonnegative(),
    notBefore: z.string().nullable(),
    /** The day on which the recording goes away. The earlier one goes first. */
    dueAt: z.string().nullable(),
    needsMb: z.number().nonnegative(),
    account: z.string().nullable(),
    /** His yes for something that costs an hour of the Mac or money, with what he saw when he said it. */
    yes: z.object({ to: z.enum(["transcribe", "spend"]), shown: z.string(), at: z.string() }).nullable(),
    /** What a site or an account told the job itself: "too many requests until 03:40". Every other reason is computed. */
    held: waitSchema.nullable(),
    step: stepSchema.nullable(),
    /** The site's or the program's own words about a failure, for "What Kick said". */
    detail: z.string().nullable(),
    /** The last time that a step or a share moved. "Nothing moved for 9 minutes" is said from it. */
    movedAt: z.string().nullable(),
    startedAt: z.string().nullable(),
    /** How often its program ended during the same step. */
    stops: z.number().int().nonnegative(),
    runner: pidSchema.nullable(),
    /** The newest programs that it started. When its own program was killed, they are still there and somebody has to end them. */
    children: z.array(pidSchema),
});
export type SavedJob = z.infer<typeof savedJobSchema>;
export const isOpen = ({ job }: Pick<SavedJob, "job">) => job.state === "queued" || job.state === "running";

/** again: from the start. resume: its own state file says how far it was. ask: never by itself, only a new click starts it. */
export type AfterStop = "again" | "resume" | "ask";

export const ASK_AGAIN = "It was stopped. It never starts again by itself: ask again.";
const KEEP_FINISHED = 50;
/** The clock looks at recordings of the last 14 days. */
const REMEMBER_MS = 30 * 24 * 3600_000;
const KEEP_CHILDREN = 8;

export type JobRequest = Pick<SavedJob, "key" | "params" | "by"> &
    Pick<SavedJob["job"], "kind" | "label" | "target"> &
    Partial<Pick<SavedJob, "first" | "idle" | "notBefore" | "dueAt" | "needsMb" | "account" | "yes">>;

/** One file for each job. Every program reads and adds without the service, and every change takes one lock. */
export class JobStore {
    /**
     * What this process could not write, because the disk is full. It counts here all the same: a job whose end nobody
     * could write down stood as "running" for ever, also when there was room again.
     */
    private readonly unwritten = new Map<string, SavedJob>();

    constructor(
        readonly dir: string,
        private readonly alive: (runner: PidRecord) => boolean = (runner) =>
            ["live", "unverified"].includes(classifyPidRecord(runner).status)
    ) {
        mkdirSync(dir, { recursive: true });
    }

    /** The oldest first. A job of a newer version stays on the disk for it, and does not show here. */
    list(): SavedJob[] {
        const ids = readdirSync(this.dir).flatMap((name) => (name.endsWith(".json") ? [name.slice(0, -5)] : []));
        return ids.flatMap((id) => this.read(id) ?? []).sort((a, b) => a.job.createdAt.localeCompare(b.job.createdAt));
    }

    read(id: string): SavedJob | undefined {
        const kept = this.unwritten.get(id);

        if (kept) {
            return kept;
        }

        const [row] = readEach([this.path(id)], (path) => readJsonFile(path, savedJobSchema));

        if (row && !row.ok) {
            logger.debug({ path: row.path, why: row.why }, "[clips] a job of another version stays on the disk for it");
        }

        return row?.ok ? row.value : undefined;
    }

    /** A person who asks for what the app does already makes the job his: it waits for no night any more. */
    add({ kind, label, target, ...request }: JobRequest): SavedJob {
        return this.locked(() => {
            const open = this.list().find((saved) => isOpen(saved) && saved.key === request.key);

            if (open) {
                const by = open.by.kind === "app" ? request.by : open.by;
                // Somebody waits for it now, so nothing puts it off any more. Else a new touch of the clip moves its time.
                return request.first || (open.idle && !request.idle)
                    ? this.save({
                          ...open,
                          by,
                          first: open.first || request.first === true,
                          idle: false,
                          notBefore: null,
                      })
                    : this.save({
                          ...open,
                          by,
                          notBefore: open.first ? open.notBefore : (request.notBefore ?? open.notBefore),
                      });
            }

            this.forgetOld();
            const createdAt = new Date().toISOString();
            const id = `job-${randomUUID().slice(0, 8)}`;
            return this.save({
                version: 1,
                job: {
                    id,
                    kind,
                    label,
                    target,
                    progress: null,
                    state: "queued",
                    message: null,
                    details: null,
                    result: null,
                    createdAt,
                    finishedAt: null,
                },
                first: false,
                idle: false,
                stepsBack: 0,
                notBefore: null,
                dueAt: null,
                needsMb: 0,
                account: null,
                yes: null,
                held: null,
                step: null,
                detail: null,
                movedAt: null,
                startedAt: null,
                stops: 0,
                runner: null,
                children: [],
                ...request,
            });
        });
    }

    /**
     * Takes a waiting job for this process. Undefined: somebody else has it, or it ended. It throws on a full disk,
     * because a start that nobody can write down would be done again by the next service.
     */
    claim(id: string): SavedJob | undefined {
        this.flush({ strict: true });
        return this.changed(id, (saved) =>
            saved.job.state === "queued"
                ? {
                      job: { ...saved.job, state: "running" },
                      held: null,
                      startedAt: new Date().toISOString(),
                      runner: buildPidRecord(),
                      children: [],
                  }
                : undefined
        );
    }

    /** A job that ended never changes again. On a full disk the change counts in this process, and `flush` writes it. */
    change(id: string, make: (saved: SavedJob) => Partial<SavedJob> | undefined): SavedJob | undefined {
        try {
            return this.changed(id, make);
        } catch (error) {
            if (!isDiskFull(error)) {
                throw error;
            }

            const next = this.next(id, make);

            if (next) {
                this.unwritten.set(id, next);
            }

            return next;
        }
    }

    /** Writes what a full disk refused. True when nothing is left to write. */
    flush({ strict = false }: { strict?: boolean } = {}): boolean {
        for (const [id, saved] of this.unwritten) {
            try {
                this.locked(() => writeJsonFile(this.path(id), savedJobSchema, saved));
                this.unwritten.delete(id);
            } catch (error) {
                if (strict || !isDiskFull(error)) {
                    throw error;
                }

                return false;
            }
        }

        return true;
    }

    private changed(id: string, make: (saved: SavedJob) => Partial<SavedJob> | undefined): SavedJob | undefined {
        return this.locked(() => {
            const next = this.next(id, make);

            if (!next) {
                return undefined;
            }

            const saved = this.save(next);
            this.unwritten.delete(id);
            return saved;
        });
    }

    /** A finished step clears the count of stops. */
    private next(id: string, make: (saved: SavedJob) => Partial<SavedJob> | undefined): SavedJob | undefined {
        const saved = this.read(id);
        const change = saved && isOpen(saved) ? make(saved) : undefined;

        if (!saved || !change) {
            return undefined;
        }

        const next = { ...saved, ...change };
        const steps = (next.step?.at ?? 0) - (saved.step?.at ?? 0);
        const now = new Date().toISOString();
        return {
            ...next,
            job: { ...next.job, finishedAt: isOpen(next) ? null : now },
            stops: change.stops ?? (steps > 0 ? 0 : next.stops),
            movedAt: steps !== 0 || next.job.progress !== saved.job.progress ? now : next.movedAt,
            runner: next.job.state === "running" ? next.runner : null,
        };
    }

    /** Remembers a program that the job started, to end it when this one is killed. */
    addChild(id: string, pid: number): void {
        this.change(id, ({ children }) => ({ children: [...children, buildPidRecord(pid)].slice(-KEEP_CHILDREN) }));
    }

    /** The first thing that a new service does: what a dead one left running. */
    recover(ruleOf: (saved: SavedJob) => AfterStop): SavedJob[] {
        return this.list().flatMap((saved) => {
            if (saved.job.state !== "running" || (saved.runner && this.alive(saved.runner))) {
                return [];
            }

            const stops = saved.stops + 1;
            const failed = (message: string): Partial<SavedJob> => ({
                stops,
                job: { ...saved.job, state: "failed", message },
            });
            const change =
                ruleOf(saved) === "ask"
                    ? failed(ASK_AGAIN)
                    : stops > 1
                      ? failed("It ended its program two times in the same step, so it does not start again by itself.")
                      : { stops, job: { ...saved.job, state: "queued" as const } };
            return this.change(saved.job.id, () => change) ?? [];
        });
    }

    /** Jobs that are no longer running and whose service is dead: one of their programs can live on all the same. */
    leftBehind(): SavedJob[] {
        return this.list().filter(
            ({ job, runner, children }) =>
                job.state !== "running" && children.length > 0 && !(runner && this.alive(runner))
        );
    }

    private path = (id: string) => join(this.dir, `${id}.json`);
    private locked = <T>(work: () => T): T => underLock(join(this.dir, "jobs"), work);

    private save(saved: SavedJob): SavedJob {
        return writeJsonFile(this.path(saved.job.id), savedJobSchema, saved);
    }

    /**
     * A run that a person stopped or that failed is not begun again by the clock, and this file is what says so. So it
     * stays for longer than the clock looks back, however many other jobs ended since then.
     */
    private isRemembered({ job }: SavedJob): boolean {
        const age = Date.now() - Date.parse(job.finishedAt ?? job.createdAt);
        return job.kind === "prepare" && job.state !== "done" && age < REMEMBER_MS;
    }

    private forgetOld(): void {
        const ended = this.list().filter((saved) => !isOpen(saved) && !this.isRemembered(saved));

        for (const { job } of ended.slice(0, Math.max(0, ended.length - KEEP_FINISHED))) {
            unlinkSync(this.path(job.id));
        }
    }
}
