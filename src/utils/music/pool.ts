import { availableParallelism } from "node:os";
import type { Stereo } from "./dsp";
import { musicCheckpoint, musicSignal } from "./process";
import { runStemJob, type StemJob } from "./stem";

/** A stem of a five-minute song holds about 115 MB, so more threads cost memory and little time is left to win. */
const MOST_THREADS = 8;

/** The longest wait for one stem. A stem of an hour takes a few minutes, so past this the thread hangs. */
const STEM_DEADLINE_MS = 900_000;

export const defaultThreads = () => Math.max(1, Math.min(MOST_THREADS, availableParallelism() - 2));

const CLOSED = "The stem threads are closed";

interface Answer {
    buffer?: Stereo;
    error?: string;
}

/** Threads that render stems. With one thread, or for one job, the work stays on the caller's own. */
export class StemPool {
    private readonly idle: Worker[] = [];
    private readonly all: Worker[] = [];
    private readonly waiting: { resolve: (worker: Worker) => void; reject: (error: Error) => void }[] = [];

    /** Ends each job that waits for its answer. */
    private readonly running = new Set<(error: Error) => void>();
    private closed = false;

    constructor(private readonly threads: number) {}

    private async borrow(): Promise<Worker> {
        const free = this.idle.pop();

        if (free) {
            return free;
        }

        if (this.all.length < this.threads) {
            const worker = new Worker(new URL("./stem-worker.ts", import.meta.url).href);
            this.all.push(worker);
            return worker;
        }

        // Each thread answers or runs into its deadline, and then this one gets its turn or the pool closes.
        return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
    }

    private giveBack(worker: Worker): void {
        const next = this.waiting.shift();

        if (next) {
            next.resolve(worker);
        } else {
            this.idle.push(worker);
        }
    }

    async run(job: StemJob): Promise<Stereo> {
        await musicCheckpoint();

        if (this.closed) {
            throw new Error(CLOSED);
        }

        if (this.threads <= 1) {
            return runStemJob(job);
        }

        const signal = musicSignal();
        const worker = await this.borrow();

        // It can close while a job waits for its turn.
        if (this.closed) {
            throw new Error(CLOSED);
        }

        const abort = Promise.withResolvers<never>();
        this.running.add(abort.reject);
        const onAbort = () => abort.reject(signal?.reason);
        const deadline = setTimeout(
            () => abort.reject(new Error(`A stem thread gave no answer in ${STEM_DEADLINE_MS / 60_000} minutes`)),
            STEM_DEADLINE_MS
        );
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            signal?.throwIfAborted();
            const answer = new Promise<Stereo>((resolve, reject) => {
                worker.onmessage = (event: MessageEvent<Answer>) => {
                    if (event.data.buffer) {
                        resolve(event.data.buffer);
                    } else {
                        reject(new Error(event.data.error ?? "A stem thread answered nothing"));
                    }
                };
                worker.onerror = (event) => reject(new Error(`A stem thread failed: ${event.message}`));
                worker.postMessage(job, job.kind === "bus" ? [job.buffer.left.buffer, job.buffer.right.buffer] : []);
            });
            return await Promise.race([answer, abort.promise]);
        } finally {
            clearTimeout(deadline);
            this.running.delete(abort.reject);
            signal?.removeEventListener("abort", onAbort);
            this.giveBack(worker);
        }
    }

    /**
     * Ends every thread, also one that is in the middle of a stem. Every job without an answer fails now: its deadline
     * would keep the process alive.
     */
    close(): void {
        this.closed = true;

        for (const reject of [...this.waiting.splice(0).map((job) => job.reject), ...this.running]) {
            reject(new Error(CLOSED));
        }

        for (const worker of this.all) {
            worker.terminate();
        }
    }
}
