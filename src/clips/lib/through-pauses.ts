import { abortableSleep } from "@genesiscz/utils/async";
import { readPaused } from "./auto";

const LOOK_MS = 1_500;

/**
 * Work of a program of its own that can be taken up where it ended, as the load of a chat. "Stop all" ends it, and it
 * begins again after Go on. `mayStop` false: it goes on, because what it writes down now cannot be had later.
 */
export async function throughPauses<T>(
    work: (signal: AbortSignal) => Promise<T>,
    {
        signal,
        mayStop = () => true,
        lookMs = LOOK_MS,
    }: { signal: AbortSignal; mayStop?: () => boolean; lookMs?: number }
): Promise<T> {
    for (;;) {
        while (await readPaused()) {
            await abortableSleep(lookMs, signal);
            signal.throwIfAborted();
        }

        const round = new AbortController();
        const timer = setInterval(async () => {
            if (mayStop() && (await readPaused())) {
                round.abort();
            }
        }, lookMs);

        try {
            return await work(AbortSignal.any([signal, round.signal]));
        } catch (error) {
            if (signal.aborted || !round.signal.aborted) {
                throw error;
            }
        } finally {
            clearInterval(timer);
        }
    }
}
