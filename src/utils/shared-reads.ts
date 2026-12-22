import { untilAborted } from "./until-aborted";

interface Held<T> {
    readonly key: string;
    readonly value: Promise<T>;
    readonly stop: AbortController;
    users: number;
    settled: boolean;
    dropped: boolean;
    idle?: Timer;
}

export interface SharedReadsOptions<T> {
    /** How many ids keep their value. The one unused for the longest time goes first. */
    limit: number;
    /** A value nobody used for this long is dropped. */
    idleMs: number;
    dispose?: (value: T) => void;
}

/**
 * One slow read per id, kept for the calls that follow and shared by the calls that arrive while it runs. A caller that
 * gives up ends only its own wait, so a stream of short calls cannot stop the read each time. A read that nobody waits
 * for stops when another read starts. A dropped value is disposed after its last user is done.
 */
export class SharedReads<T> {
    private readonly held = new Map<string, Held<T>>();

    constructor(private readonly options: SharedReadsOptions<T>) {}

    /** Runs `work` on the value of `id`. Another `key` than the kept one reads again. */
    async use<R>(
        {
            id,
            key,
            load,
            signal,
        }: { id: string; key: string; load: (signal: AbortSignal) => Promise<T>; signal?: AbortSignal },
        work: (value: T) => Promise<R>
    ): Promise<R> {
        signal?.throwIfAborted();
        const row = this.take(id, key, load);
        row.users++;
        clearTimeout(row.idle);

        try {
            return await work(await untilAborted(row.value, signal));
        } finally {
            row.users--;

            if (row.users === 0) {
                this.leave(id, row);
            }
        }
    }

    private take(id: string, key: string, load: (signal: AbortSignal) => Promise<T>): Held<T> {
        const known = this.held.get(id);

        if (known?.key === key) {
            this.held.delete(id);
            this.held.set(id, known);
            return known;
        }

        for (const [other, row] of [...this.held]) {
            if (other === id || (!row.settled && row.users === 0)) {
                this.drop(other, row);
            }
        }

        const stop = new AbortController();
        const row: Held<T> = {
            key,
            stop,
            value: (async () => load(stop.signal))(),
            users: 0,
            settled: false,
            dropped: false,
        };
        row.value.then(
            () => {
                row.settled = true;
            },
            () => {
                row.settled = true;

                // A failed read is not kept: the next call reads again.
                if (this.held.get(id) === row) {
                    this.held.delete(id);
                }
            }
        );
        this.held.set(id, row);

        for (const [other, old] of [...this.held].slice(0, -this.options.limit)) {
            this.drop(other, old);
        }

        return row;
    }

    private drop(id: string, row: Held<T>): void {
        this.held.delete(id);
        row.dropped = true;

        if (row.users === 0) {
            this.release(row);
        }
    }

    private leave(id: string, row: Held<T>): void {
        if (row.dropped) {
            this.release(row);
            return;
        }

        row.idle = setTimeout(() => this.drop(id, row), this.options.idleMs);
        row.idle.unref();
    }

    private release(row: Held<T>): void {
        clearTimeout(row.idle);

        if (!row.settled) {
            row.stop.abort(new Error("Nobody waits for this read any more"));
        }

        row.value.then(
            (value) => this.options.dispose?.(value),
            () => undefined
        );
    }
}
