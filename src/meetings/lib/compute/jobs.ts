import { withTimeout } from "@genesiscz/utils/async";
import { sha256Json } from "@genesiscz/utils/hash";
import {
    type Failure,
    type Fault,
    fail,
    type Job,
    kindLimits,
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
    lease?: symbol;
    detach?: () => void;
}
interface Upload {
    signal: AbortSignal;
    bytes: number;
    accept(body: Uint8Array): Outcome;
    release(): void;
}
type Options = {
    ledger: Ledger;
    workers: WorkerBinding[];
    clock?: () => number;
    ownerBytes?: number;
    totalBytes?: number;
};
const keyOf = (owner: string, intent: string) => `${owner}:${intent}`;

/** No job may leave its original principal, even if a credential changes during processing. */
export class ComputeHost {
    readonly #work = new Map<string, Ticket>();
    readonly #outputs = new Map<
        string,
        { result: Result; timer: ReturnType<typeof setTimeout>; authorize: () => boolean; detach?: () => void }
    >();
    readonly #running = new Map<string, Promise<void>>();
    readonly #subscribers = new Map<string, (row: Receipt) => void>();
    readonly #ledger: Ledger;
    readonly #workers: Map<string, WorkerBinding>;
    readonly #now: () => number;
    readonly #ownerBytes: number;
    readonly #totalBytes: number;
    #closed = false;
    constructor({
        ledger,
        workers,
        clock = Date.now,
        ownerBytes = 2 * limits.audio,
        totalBytes = 8 * 1024 * 1024,
    }: Options) {
        if (![ownerBytes, totalBytes].every((n) => Number.isSafeInteger(n) && n > 0)) {
            throw new RangeError("Invalid compute budget");
        }
        this.#ownerBytes = ownerBytes;
        this.#totalBytes = totalBytes;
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
            total += t.lease ? t.submission.bytes : (t.data?.length ?? 0);
        }
        return total;
    }
    read(owner: string, intent: string): Outcome {
        const key = keyOf(owner, intent);
        const ticket = this.#work.get(key);
        if (ticket && !ticket.authorize()) {
            this.stop(ticket.row, "cancelled");
        }
        const stored = this.#outputs.get(key);
        if (stored && !stored.authorize()) {
            this.release(key);
        }
        const row = this.#ledger.read(owner, intent);
        if ("fault" in row) {
            if (ticket && !terminal(ticket.row)) {
                this.stop(ticket.row, "timeout");
            }
            this.release(key);
            return row;
        }
        if (row.expiresMs > this.#now()) {
            return row;
        }
        if (terminal(row)) {
            this.release(keyOf(owner, intent));
            return row;
        }
        return this.stop(row, "timeout");
    }
    submit({
        owner,
        submission: value,
        authorize = () => true,
        revoked,
    }: {
        owner: string;
        submission: Submission;
        /** Asked again before the job's input or output moves. */
        authorize?: () => boolean;
        /** The principal's revocation cancels the job. */
        revoked?: AbortSignal;
    }): Outcome {
        if (this.#closed || revoked?.aborted || !authorize()) {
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
        for (const t of this.#work.values()) {
            if (!terminal(t.row) && t.row.expiresMs <= this.#now()) {
                this.stop(t.row, "timeout");
            }
        }
        const row = this.#ledger.claim(owner, submission);
        if ("fault" in row) {
            return row;
        }
        const key = keyOf(owner, row.intent);
        if (!this.#work.has(key) && row.status.state === "awaiting") {
            const ticket: Ticket = { row, submission, authorize, abort: new AbortController() };
            if (revoked) {
                const revoke = () => this.cancel(owner, row.intent);
                revoked.addEventListener("abort", revoke, { once: true });
                ticket.detach = () => revoked.removeEventListener("abort", revoke);
            }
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
    uploading(owner: string, id: string) {
        return !!this.#work.get(keyOf(owner, id))?.lease;
    }
    lease(owner: string, id: string): Upload | Failure {
        const t = this.#work.get(keyOf(owner, id));
        if (!t) {
            return fail("missing");
        }
        if (t.lease || t.row.status.state !== "awaiting" || !t.authorize()) {
            return fail("conflict");
        }
        if (t.row.expiresMs <= this.#now()) {
            this.stop(t.row, "timeout");
            return fail("expired");
        }
        const bytes = t.submission.bytes;
        const owned = Array.from(this.#work.values()).filter((x) => x.row.owner === owner);
        const retained = owned.reduce((total, x) => total + (x.data?.length ?? 0), 0);
        if (
            this.bufferedBytes + bytes > this.#totalBytes ||
            retained + bytes > this.#ownerBytes ||
            owned.some((x) => x.lease || x.row.status.state === "queued")
        ) {
            return fail("limit");
        }
        const token = Symbol();
        t.lease = token;
        const release = () => {
            if (t.lease === token) {
                t.lease = undefined;
            }
        };
        return {
            bytes,
            signal: t.abort.signal,
            release,
            accept: (body) => {
                if (t.lease !== token || t.abort.signal.aborted) {
                    return fail("conflict");
                }
                release();
                return this.enqueue(t, body);
            },
        };
    }
    accept(owner: string, job: Job): Outcome {
        const t = this.#work.get(keyOf(owner, job.submission.intent));
        if (!t) {
            return fail("missing");
        }
        if (!Bun.deepEquals(job.submission, t.submission)) {
            return fail("invalid");
        }
        const upload = this.lease(owner, job.submission.intent);
        return "fault" in upload ? upload : upload.accept(job.body);
    }
    private enqueue(t: Ticket, body: Uint8Array): Outcome {
        if (!t.authorize()) {
            return this.stop(t.row, "cancelled");
        }
        if (!validateJob({ submission: t.submission, body })) {
            return fail("invalid");
        }
        const queued = this.transition(t, { state: "queued" });
        if ("fault" in queued || terminal(queued)) {
            return queued;
        }
        t.data = Uint8Array.from(body);
        this.dispatch();
        return queued;
    }
    private transition(t: Ticket, next: Receipt["status"]): Outcome {
        const { row } = t;
        const updated = this.#ledger.advance({ ...row, expectedSeq: row.seq, next });
        if ("fault" in updated) {
            // A missing or replaced receipt ends this host's authority over the old buffers.
            const key = keyOf(row.owner, row.intent);
            t.abort.abort();
            clearTimeout(t.timer);
            this.#subscribers.delete(key);
            if (!this.#running.has(key)) {
                this.clear(t);
            }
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
        t.lease = undefined;
        t.detach?.();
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
                Array.from(this.#running.keys()).some((k) => k.startsWith(`${t.row.owner}:`))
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
            let workerExit: Promise<unknown> | undefined;
            const task = Promise.resolve()
                .then(async () => {
                    if (t.abort.signal.aborted || !t.authorize()) {
                        this.stop(t.row, "cancelled");
                        return;
                    }
                    const worker = this.#workers.get(t.submission.profile)!;
                    const reply = await localCompute({
                        worker: {
                            profile: worker.profile,
                            execute(job, scope) {
                                const execution = worker.execute(job, scope);
                                workerExit = execution;
                                return execution;
                            },
                        },
                    }).run(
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
                    this.#outputs.set(key, { result: reply, timer, authorize: t.authorize, detach: t.detach });
                    t.detach = undefined;
                    const saved = this.transition(t, { state: "done", resultHash: sha256Json(reply) });
                    if ("fault" in saved || saved.status.state !== "done") {
                        this.release(key);
                    }
                })
                .catch(() => {
                    this.release(key);
                    this.stop(t.row, "failed");
                })
                .finally(async () => {
                    // Aborting a wait may precede the worker's own cleanup. Keep its slot until then.
                    if (workerExit) {
                        await Promise.allSettled([workerExit]);
                    }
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
        const output = this.#outputs.get(key);
        clearTimeout(output?.timer);
        output?.detach?.();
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
    async cancelAndWait(owner: string, intent: string): Promise<Outcome> {
        const outcome = this.cancel(owner, intent);
        const running = this.#running.get(keyOf(owner, intent));
        if (running) {
            try {
                await withTimeout(running, 2000);
            } catch {
                return fail("unknown");
            }
        }
        return outcome;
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
        return () => {
            if (this.#subscribers.get(key) === emit) {
                this.#subscribers.delete(key);
            }
        };
    }
    async settled() {
        const lifetimes = Array.from(this.#work.values(), (t) => kindLimits[t.submission.spec.kind].lifetime);
        const deadline = Date.now() + Math.max(limits.lifetime, ...lifetimes) + 2000;
        while (this.#running.size) {
            await withTimeout(Promise.all(this.#running.values()), Math.max(1, deadline - Date.now()));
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
