import { clamp, round } from "./series";
import { type Column, STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalNeed, type SignalSpan } from "./types";
import { effortIn, type HeardEvent, heard } from "./voice-usual";

/** A sound that Apple's classifier knows by name. The file of the signal says which one and when it counts. */
export abstract class HeardSignal extends ClipSignal {
    override readonly needs: readonly SignalNeed[] = ["sound"];
    abstract readonly column: Column;
    /** From here on it is an event, and down to here it goes on; over a gap of this length it is still the same one. */
    readonly opens: { open: number; keep: number; gapSec: number; leastSec: number } = {
        open: 0.35,
        keep: 0.2,
        gapSec: 0.5,
        leastSec: 0.5,
    };
    /** A sound of this length has the full score. */
    readonly fullSec: number = 3;
    abstract say(event: HeardEvent): string;

    measure({ tracks }: SignalInput): SignalSpan[] {
        if (!tracks) {
            return [];
        }

        return heard(tracks, this.column, this.opens).map((event) => {
            const { loud, pitch } = effortIn(tracks, event.from, event.to);
            return {
                fromSec: event.from * STEP_SEC,
                toSec: event.to * STEP_SEC,
                peakSec: event.peak * STEP_SEC,
                score: round(
                    clamp(0.6 * event.top + 0.25 * clamp(event.lengthSec / this.fullSec) + 0.15 * Math.max(loud, pitch))
                ),
                sure: round(clamp(0.2 + 0.6 * event.top)),
                say: this.say(event),
            };
        });
    }
}

export const forSeconds = (lengthSec: number) => `for ${round(lengthSec, 10)} s`;
