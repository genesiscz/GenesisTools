import { availableParallelism } from "node:os";
import type { Stereo } from "./dsp";
import { musicCheckpoint, musicSignal } from "./process";
import { runStemJob, type StemJob } from "./stem";

/** A stem of a five-minute song holds about 115 MB, so more threads cost memory and little time is left to win. */
const MOST_THREADS = 8;

export const defaultThreads = () => Math.max(1, Math.min(MOST_THREADS, availableParallelism() - 2));

interface Answer {
    buffer?: Stereo;
    error?: string;
}

/** Threads that render stems. With one thread, or for one job, the work stays on the caller's own. */
export class StemPool {
    private readonly idle: Worker[] = [];
    private readonly all: Worker[] = [];
    private readonly waiting: ((worker: Worker) => void)[] = [];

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

        return new Promise((resolve) => this.waiting.push(resolve));
    }

    private giveBack(worker: Worker): void {
        const next = this.waiting.shift();

        if (next) {
            next(worker);
        } else {
            this.idle.push(worker);
        }
    }

    async run(job: StemJob): Promise<Stereo> {
        await musicCheckpoint();

        if (this.threads <= 1) {
            return runStemJob(job);
        }

        const signal = musicSignal();
        const worker = await this.borrow();
        signal?.throwIfAborted();

        try {
            return await new Promise<Stereo>((resolve, reject) => {
                const abort = () => reject(signal?.reason);
                signal?.addEventListener("abort", abort, { once: true });
                worker.onmessage = (event: MessageEvent<Answer>) => {
                    signal?.removeEventListener("abort", abort);

                    if (event.data.buffer) {
                        resolve(event.data.buffer);
                    } else {
                        reject(new Error(event.data.error ?? "A stem thread answered nothing"));
                    }
                };
                worker.onerror = (event) => {
                    signal?.removeEventListener("abort", abort);
                    reject(new Error(`A stem thread failed: ${event.message}`));
                };
                worker.postMessage(job, job.kind === "bus" ? [job.buffer.left.buffer, job.buffer.right.buffer] : []);
            });
        } finally {
            this.giveBack(worker);
        }
    }

    /** Ends every thread, also one that is in the middle of a stem. */
    close(): void {
        for (const worker of this.all) {
            worker.terminate();
        }
    }
}
