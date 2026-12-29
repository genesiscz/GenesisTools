import type { ChatLine, SignalSpan } from "./types";

/** What everybody assumes when nothing can be measured. */
export const USUAL_DELAY_SEC = 6;
const LEAST_SEC = 2;
const MOST_SEC = 15;
/** Fewer moments than this, or a weaker answer, measure nothing. */
const LEAST_MOMENTS = 12;
const LEAST_RISE = 1.6;
const OVER_SEC = 3;

/**
 * How many seconds after something happened this chat answers. The site, the streamer's own delay and the speed of the
 * chat decide it, so it is measured: by which delay do the reactions follow his loudest moments best?
 */
export function chatDelay(chat: readonly ChatLine[], loud: readonly Pick<SignalSpan, "peakSec" | "score">[]): number {
    const reactions = chat.filter((line) => line.kinds.length > 0).map((line) => line.atSec);
    const first = chat[0]?.atSec ?? 0;
    const last = chat[chat.length - 1]?.atSec ?? 0;
    const moments = loud
        .filter((span) => span.score >= 0.5 && span.peakSec > first && span.peakSec < last - MOST_SEC - OVER_SEC)
        .map((span) => span.peakSec);

    if (moments.length < LEAST_MOMENTS || last - first < 600) {
        return USUAL_DELAY_SEC;
    }

    const perSec = reactions.length / (last - first);
    const seconds = new Map<number, number>();

    for (const atSec of reactions) {
        const second = Math.floor(atSec);
        seconds.set(second, (seconds.get(second) ?? 0) + 1);
    }

    let best = { delay: USUAL_DELAY_SEC, rise: 0 };

    for (let delay = LEAST_SEC; delay <= MOST_SEC; delay++) {
        let count = 0;

        for (const peakSec of moments) {
            for (let i = 0; i < OVER_SEC; i++) {
                count += seconds.get(Math.floor(peakSec) + delay - 1 + i) ?? 0;
            }
        }

        const rise = count / (moments.length * OVER_SEC) / Math.max(1e-6, perSec);

        if (rise > best.rise) {
            best = { delay, rise };
        }
    }

    return best.rise >= LEAST_RISE ? best.delay : USUAL_DELAY_SEC;
}
