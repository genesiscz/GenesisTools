import { clamp, round } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";
import { voiceUsual } from "./voice-usual";

const LOUD_SIGNALS = ["laugh", "shout", "scream"] as const;
const LEAST_LOUD = 0.35;
/** The silence begins at most this long after the loud part. */
const WITHIN_SEC = 1.5;
const LEAST_SEC = 2;
const FULL_SEC = 6;
/** Longer than this it is a break and no pause. */
const MOST_SEC = 20;
/** So far below his usual voice nobody speaks. */
const BELOW_DB = 12;

/** Something loud, and then nobody says a word: the pause after the disaster. */
export class QuietAfterLoudSignal extends ClipSignal {
    readonly id = "quiet-after-loud";
    readonly title = "Silence after something loud";
    readonly group = "voice";
    readonly reason = "quiet";
    readonly needs = ["sound"] as const;
    readonly words = {
        noun: "silence after something loud",
        phrase: "it gets loud, and then nobody says a word",
        none: "it is never quiet after something loud",
    };
    override readonly after = LOUD_SIGNALS;

    measure({ tracks, of }: SignalInput): SignalSpan[] {
        if (!tracks) {
            return [];
        }

        const db = tracks.column("db");
        const speech = tracks.column("speech");
        const { usualDb } = voiceUsual(tracks);
        const isQuiet = (i: number) => speech[i] < 0.35 && db[i] < usualDb - BELOW_DB;
        const loud = LOUD_SIGNALS.flatMap((id) => of(id)).filter((span) => span.score >= LEAST_LOUD);
        const found: SignalSpan[] = [];

        for (const span of loud) {
            const end = tracks.step(span.toSec);
            let from = end;

            while (from < end + WITHIN_SEC / STEP_SEC && !isQuiet(from)) {
                from++;
            }

            let to = from;

            while (to < tracks.length && isQuiet(to)) {
                to++;
            }

            const lengthSec = (to - from) * STEP_SEC;

            if (
                lengthSec < LEAST_SEC ||
                lengthSec > MOST_SEC ||
                found.some((other) => other.fromSec === from * STEP_SEC)
            ) {
                continue;
            }

            found.push({
                fromSec: from * STEP_SEC,
                toSec: to * STEP_SEC,
                peakSec: from * STEP_SEC,
                score: round(clamp(0.5 * clamp(lengthSec / FULL_SEC) + 0.5 * span.score)),
                sure: 0.75,
                say: `it gets loud, and then nobody says a word for ${round(lengthSec, 10)} s`,
            });
        }

        return found;
    }
}
