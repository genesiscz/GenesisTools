import { clamp, eventsOf, highestIn, round, scoreOfZ } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";
import { voiceUsual } from "./voice-usual";

/** He speaks much faster than he usually does: a story at its height, or panic. */
export class FastSpeechSignal extends ClipSignal {
    readonly id = "fast-speech";
    readonly title = "Fast speech";
    readonly group = "voice";
    readonly reason = "said";
    readonly needs = ["sound"] as const;
    readonly words = {
        noun: "burst of fast speech",
        phrase: "he speaks much faster",
        none: "he never speaks much faster",
    };
    override readonly offBecause = "viewers clipped its strongest moments half as often as any other second";

    measure({ tracks }: SignalInput): SignalSpan[] {
        if (!tracks) {
            return [];
        }

        const { pace } = voiceUsual(tracks);
        const syllables = tracks.column("syllables");
        return eventsOf(pace, { open: 2, keep: 1.2, gap: 4, least: 2 }).map(({ from, to, peak, top }) => {
            const perSec = (highestIn(syllables, from, to) ?? 0) / STEP_SEC;
            return {
                // The pace of a step is the pace of the five seconds before it.
                fromSec: Math.max(0, from * STEP_SEC - 5),
                toSec: to * STEP_SEC,
                peakSec: Math.max(0, peak * STEP_SEC - 2.5),
                score: round(scoreOfZ(top)),
                sure: round(clamp(0.5 + perSec / 40)),
                say: "he speaks much faster than usual",
            };
        });
    }
}
