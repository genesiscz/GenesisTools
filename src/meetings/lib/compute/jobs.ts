import { sha256Json } from "@genesiscz/utils/hash";
import {
    type Failure,
    type Fault,
    fail,
    type Job,
    limits,
    type Result,
    type Submission,
    submissionSchema,
    validateJob,
} from "./contract";
import { type Ledger, type Outcome, type Receipt, terminal } from "./ledger";
import { localCompute, type WorkerBinding } from "./local";

interface Ticket {
    row: Receipt;
    submission: Submission;
    data?: Uint8Array;
    abort: AbortController;
    timer?: ReturnType<typeof setTimeout>;
    authorize: () => boolean;
}
type Options = { ledger: Ledger; workers: WorkerBinding[]; clock?: () => number };
const keyOf = (owner: string, intent: string) => owner + ":" + intent;

/** No job may leave its original principal, even if a credential changes during processing. */
export class ComputeHost {
    readonly #work = new Map<string, Ticket>();
    readonly #outputs = new Map<string, { result: Result; timer: ReturnType<typeof setTimeout> }>();
    readonly #running = new Map<string, Promise<void>>();
    readonly #subscribers = new Map<string, (row: Receipt) => void>();
    readonly #ledger: Ledger;
    readonly #workers: Map<string, WorkerBinding>;
    readonly #now: () => number;
    #closed = false;
    constructor({ ledger, workers, clock = Date.now }: Options) {
        this.#ledger = ledger;
        this.#now = clock;
        this.#workers = new Map(workers.map((w) => [w.profile.id, w]));
        if (this.#workers.size !== workers.length) {
            throw new Error("Duplicate compute profile");
        }
        ledger.recover();
    }
    get bufferedBytes() {
        let total = 0;
        for (const t of this.#work.values()) {
            total += t.data?.length ?? 0;
        }
        return total;
    }
    read(owner: string, intent: string): Outcome {
        const row = this.#ledger.read(owner, intent);
        if ("fault" in row || row.expiresMs > this.#now()) {
            return row;
        }
        if (terminal(row)) {
            this.release(keyOf(owner, intent));
            return row;
        }
        return this.stop(row, "timeout");
    }
    submit(owner: string, value: Submission, authorize: () => boolean = () => true): Outcome {
        if (this.#closed || !authorize()) {
            return fail("unavailable");
        }
        const parsed = submissionSchema.safeParse(value);
        if (!parsed.success) {
            return fail("invalid");
        }
        const submission = parsed.data;
        if (this.#workers.get(submission.profile)?.profile.kind !== submission.spec.kind) {
            return fail("unavailable");
        }
        const row = this.#ledger.claim(owner, submission);
        if ("fault" in row) {
            return row;
        }
        const key = keyOf(owner, row.intent);
        if (!this.#work.has(key) && row.status.state === "awaiting") {
            const ticket = { row, submission, authorize, abort: new AbortController() };
            this.#work.set(key, ticket);
            this.schedule(ticket);
        }
        return this.read(owner, row.intent);
    }
    private schedule(t: Ticket) {
        clearTimeout(t.timer);
        t.timer = setTimeout(() => this.stop(t.row, "timeout"), Math.max(1, t.row.expiresMs - this.#now()));
        t.timer.unref();
    }
    descriptor(owner: string, id: string) {
        return this.#work.get(keyOf(owner, id))?.submission;
    }
    accept(owner: string, job: Job): Outcome {
        const t = this.#work.get(keyOf(owner, job.submission.intent));
        if (!t) {
            return fail("missing");
        }
        if (t.row.status.state !== "awaiting" || !t.authorize()) {
            return fail("conflict");
        }
        if (!validateJob(job) || !Bun.deepEquals(job.submission, t.submission)) {
            return fail("invalid");
        }
        if (
            this.bufferedBytes + job.body.length > 8 * 1024 * 1024 ||
            Array.from(this.#work.values()).some((x) => x.row.owner === owner && x.row.status.state === "queued")
        ) {
            return fail("limit");
        }
        const queued = this.transition(t, { state: "queued" });
        if ("fault" in queued || terminal(queued)) {
            return queued;
        }
        t.data = Uint8Array.from(job.body);
        this.dispatch();
        return queued;
    }
    private transition(t: Ticket, next: Receipt["status"]): Outcome {
        const { row } = t;
        const updated = this.#ledger.advance({ ...row, expectedSeq: row.seq, next });
        if ("fault" in updated) {
            return updated;
        }
        t.row = updated;
        const key = keyOf(row.owner, row.intent);
        if (terminal(updated)) {
            clearTimeout(t.timer);
            if (!this.#running.has(key)) {
                this.clear(t);
            }
        } else {
            this.schedule(t);
        }
        this.#subscribers.get(key)?.(updated);
        return updated;
    }
    private clear(t: Ticket) {
        t.data?.fill(0);
        clearTimeout(t.timer);
        this.#work.delete(keyOf(t.row.owner, t.row.intent));
    }
    private dispatch() {
        if (this.#closed) {
            return;
        }
        for (const [key, t] of this.#work) {
            if (this.#running.size >= 2) {
                return;
            }
            if (
                t.row.status.state !== "queued" ||
                !t.data ||
                Array.from(this.#running.keys()).some((k) => k.startsWith(t.row.owner + ":"))
            ) {
                continue;
            }
            if (!t.authorize()) {
                this.stop(t.row, "cancelled");
                continue;
            }
            const running = this.transition(t, { state: "running" });
            if ("fault" in running || terminal(running)) {
                continue;
            }
            const data = t.data;
            const task = Promise.resolve()
                .then(async () => {
                    if (t.abort.signal.aborted || !t.authorize()) {
                        this.stop(t.row, "cancelled");
                        return;
                    }
                    const worker = this.#workers.get(t.submission.profile)!;
                    const reply = await localCompute(worker).run(
                        { submission: t.submission, body: data },
                        {
                            deadlineMs: Date.now() + Math.max(0, running.expiresMs - this.#now()),
                            signal: t.abort.signal,
                            onProgress: () => {},
                        }
                    );
                    if (terminal(t.row)) {
                        return;
                    }
                    if (!t.authorize() || "fault" in reply) {
                        this.stop(t.row, "fault" in reply ? reply.fault : "cancelled");
                        return;
                    }
                    const timer = setTimeout(() => this.release(key), limits.retrieval);
                    timer.unref();
                    this.#outputs.set(key, { result: reply, timer });
                    const saved = this.transition(t, { state: "done", resultHash: sha256Json(reply) });
                    if ("fault" in saved || saved.status.state !== "done") {
                        this.release(key);
                    }
                })
                .catch(() => {
                    this.release(key);
                    this.stop(t.row, "failed");
                })
                .finally(() => {
                    this.clear(t);
                    this.#running.delete(key);
                    this.dispatch();
                });
            this.#running.set(key, task);
        }
    }
    private stop(row: Receipt, reason: Fault): Outcome {
        const ticket = this.#work.get(keyOf(row.owner, row.intent));
        if (!ticket || terminal(ticket.row)) {
            return ticket?.row ?? row;
        }
        ticket.abort.abort();
        return this.transition(ticket, { state: "stopped", fault: reason });
    }
    private release(key: string) {
        clearTimeout(this.#outputs.get(key)?.timer);
        this.#outputs.delete(key);
    }
    cancel(owner: string, intent: string): Outcome {
        const row = this.read(owner, intent);
        if ("fault" in row) {
            return row;
        }
        this.release(keyOf(owner, intent));
        return terminal(row) ? row : this.stop(row, "cancelled");
    }
    result(owner: string, intent: string): Result | Failure {
        const row = this.read(owner, intent);
        if ("fault" in row) {
            return row;
        }
        if (row.status.state !== "done") {
            return fail(row.status.state === "stopped" ? row.status.fault : "conflict");
        }
        const output = this.#outputs.get(keyOf(owner, intent));
        return output && sha256Json(output.result) === row.status.resultHash
            ? structuredClone(output.result)
            : fail("expired");
    }
    subscribe(owner: string, intent: string, emit: (row: Receipt) => void) {
        const key = keyOf(owner, intent);
        if (this.#subscribers.has(key)) {
            return;
        }
        this.#subscribers.set(key, emit);
        return () => this.#subscribers.delete(key);
    }
    async settled() {
        while (this.#running.size) {
            await Promise.all(this.#running.values());
        }
    }
    [Symbol.dispose]() {
        this.#closed = true;
        for (const t of this.#work.values()) {
            this.stop(t.row, "cancelled");
        }
        for (const key of this.#outputs.keys()) {
            this.release(key);
        }
        this.#subscribers.clear();
    }
}
