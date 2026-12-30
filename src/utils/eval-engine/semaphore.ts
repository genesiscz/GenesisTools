/** A counting semaphore. `acquire` answers false when its signal aborts before a place is free. */
export function semaphore(size: number) {
    let free = size;
    const waiting: (() => void)[] = [];
    return {
        acquire: (signal?: AbortSignal) =>
            new Promise<boolean>((done) => {
                if (signal?.aborted) {
                    done(false);
                    return;
                }
                const ready = () => {
                    signal?.removeEventListener("abort", abort);
                    done(true);
                };
                const abort = () => {
                    const index = waiting.indexOf(ready);
                    if (index >= 0) {
                        waiting.splice(index, 1);
                    }
                    signal?.removeEventListener("abort", abort);
                    done(false);
                };
                if (free > 0) {
                    free--;
                    ready();
                } else {
                    signal?.addEventListener("abort", abort, { once: true });
                    waiting.push(ready);
                }
            }),
        release: () => {
            const next = waiting.shift();
            if (next) {
                next();
            } else {
                free++;
            }
        },
    };
}
