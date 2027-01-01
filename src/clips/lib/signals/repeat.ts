import { clamp, eventsOf, meanIn, round, zAboveUsual } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

const OPEN = 0.6;
const KEEP = 0.5;
const LEAST_SEC = 1.5;
/** A beat repeats itself better than any voice, so music rules it out. */
const MOST_MUSIC = 0.35;
const LEAST_SPEECH = 0.4;
/** A pickaxe repeats itself for minutes, quietly; who says a word eight times says it loud. */
const LEAST_LOUD_Z = 0.6;
const LEAST_VOICED = 0.4;

/** He says one word or one sound again and again: "ne ne ne ne ne". Heard by the shape of the sound, without words. */
export class RepeatSignal extends ClipSignal {
    readonly id = "repeat";
    readonly title = "The same again and again";
    readonly group = "voice";
    readonly reason = "said";
    readonly needs = ["sound"] as const;
    readonly words = {
        noun: "repeated word",
        phrase: "he says the same again and again",
        none: "he repeats nothing",
    };
    override readonly offBecause =
        "one of its ten strongest was a word said again and again; the others were sounds of a game";

    measure({ tracks }: SignalInput): SignalSpan[] {
        if (!tracks) {
            return [];
        }

        const again = tracks.column("again");
        const loud = zAboveUsual(tracks.column("db"), { floor: 2, stepSec: STEP_SEC });
        return eventsOf(again, { open: OPEN, keep: KEEP, gap: 1, least: LEAST_SEC / STEP_SEC }).flatMap((event) => {
            const { from, to, peak, top } = event;
            const isVoice =
                (meanIn(tracks.column("speech"), from, to) ?? 0) >= LEAST_SPEECH &&
                (meanIn(tracks.column("music"), from, to) ?? 0) <= MOST_MUSIC &&
                (meanIn(tracks.column("voiced"), from, to) ?? 0) >= LEAST_VOICED &&
                (meanIn(loud, from, to) ?? 0) >= LEAST_LOUD_Z;
            const lengthSec = (to - from) * STEP_SEC;
            return isVoice
                ? [
                      {
                          // The likeness of a step is that of the three seconds before it.
                          fromSec: Math.max(0, from * STEP_SEC - 3),
                          toSec: to * STEP_SEC,
                          peakSec: Math.max(0, peak * STEP_SEC - 1.5),
                          score: round(clamp(0.7 * clamp((top - 0.5) * 2.5) + 0.3 * clamp(lengthSec / 5))),
                          sure: 0.5,
                          say: "he says the same again and again",
                      },
                  ]
                : [];
        });
    }
}
