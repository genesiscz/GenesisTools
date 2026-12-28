import { clamp, eventsOf, meanIn, round, scoreOfZ } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";
import { voiceUsual } from "./voice-usual";

const OPEN_Z = 2.5;
const KEEP_Z = 1.5;
/** How much lower the voice was in the seconds before, in half tones over the usual spread: a high voice alone is no jump. */
const JUMP_Z = 1.5;
const BEFORE_STEPS = 6;
/** Music has a pitch too. */
const MOST_MUSIC = 0.6;

/** The voice jumps up: surprise, excitement, or a voice that he plays. */
export class VoiceJumpSignal extends ClipSignal {
    readonly id = "voice-jump";
    readonly title = "The voice jumps up";
    readonly group = "voice";
    readonly reason = "shout";
    readonly needs = ["sound"] as const;
    readonly words = { noun: "jump of the voice", phrase: "his voice jumps up", none: "his voice never jumps up" };
    override readonly offBecause = "three of its ten strongest were a jump of his voice";

    measure({ tracks }: SignalInput): SignalSpan[] {
        if (!tracks) {
            return [];
        }

        const { pitch } = voiceUsual(tracks);
        const music = tracks.column("music");
        return eventsOf(pitch, { open: OPEN_Z, keep: KEEP_Z, gap: 1, least: 2 }).flatMap(({ from, to, peak, top }) => {
            const before = meanIn(pitch, from - BEFORE_STEPS, from);

            if (before === null || top - before < JUMP_Z || (meanIn(music, from, to) ?? 0) > MOST_MUSIC) {
                return [];
            }

            const lengthSec = (to - from) * STEP_SEC;
            return [
                {
                    fromSec: from * STEP_SEC,
                    toSec: to * STEP_SEC,
                    peakSec: peak * STEP_SEC,
                    score: round(clamp(0.7 * scoreOfZ(top) + 0.3 * clamp(lengthSec / 4))),
                    sure: 0.6,
                    say: "his voice jumps up",
                },
            ];
        });
    }
}
