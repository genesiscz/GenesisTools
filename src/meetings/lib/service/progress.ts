import type { RpcProgress } from "@genesiscz/utils/rpc/peer";

/**
 * How often a running call says again that it works (`progressBeat`). Far under every client's deadline (the window
 * waits 60 s of silence), so a long call ends by its answer and a deadline still catches a service that hangs.
 */
export const MEETINGS_CALL_BEAT_MS = 15_000;

/** The longest silence the beat covers. The slowest measured stretch without a step is about 400 s. */
export const MEETINGS_CALL_QUIET_MS = 600_000;

/**
 * A running call's progress with a beat: each step goes out at once, and the newest one again every `everyMs` until
 * `stop` (an empty step before the first one). A client's deadline restarts on each `$/progress`, so it measures how
 * long the service was silent, never how long the work takes. The beat stops after `maxQuietMs` without a real step:
 * it runs beside the handler, so without that bound a handler stuck on a promise would never reach the deadline. Why
 * the beat exists: a suggest with a cold voice pass ran 116 s on a 172-minute meeting, about 400 s at background
 * priority, and its reading phases before the voice pass send no step of their own; the window's fixed deadline failed
 * the call while the service went on working.
 */
export function progressBeat(
    send: (update: RpcProgress) => void,
    everyMs: number,
    maxQuietMs = MEETINGS_CALL_QUIET_MS
) {
    let last: RpcProgress = {};
    let heardAt = performance.now();
    const beat = () => {
        if (performance.now() - heardAt < maxQuietMs) {
            send(last);
        }
    };
    const timer = everyMs > 0 ? setInterval(beat, everyMs) : undefined;
    timer?.unref?.();
    return {
        progress(update: RpcProgress): void {
            last = update;
            heardAt = performance.now();
            send(update);
        },
        stop(): void {
            if (timer) {
                clearInterval(timer);
            }
        },
    };
}
