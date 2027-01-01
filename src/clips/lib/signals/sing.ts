import { clamp, highestIn, meanIn, round, zAboveUsual } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";
import { heard } from "./voice-usual";
import { sayWhose, shareOf, VOICE_ASKS, whoseVoice } from "./whose-voice";

/**
 * A song in the background is sung too. A held tone is a moment when it is louder than the usual of the evening, a voice
 * and no band: of 1,761 stretches that the classifier calls singing 192 are, and viewers clipped those twice as often as
 * any other second (six recordings, 2026-12-28). The two best moments of one evening were a man who moos.
 */
const LEAST_LOUD_Z = 0.6;
const FULL_LOUD_Z = 1.6;
const MOST_MUSIC = 0.3;
const LEAST_VOICED = 0.5;

/** Somebody holds a tone: he sings, hums, howls or moos. */
export class SingSignal extends ClipSignal {
    readonly id = "sing";
    readonly title = "Sings or holds a tone";
    readonly group = "voice";
    readonly reason = "sound";
    readonly needs = ["sound"] as const;
    readonly words = { noun: "held tone", phrase: "somebody sings or holds a tone", none: "nobody sings" };
    override readonly weight = 4;
    override readonly after = VOICE_ASKS;

    measure(input: SignalInput): SignalSpan[] {
        const { tracks } = input;

        if (!tracks) {
            return [];
        }

        const loudness = zAboveUsual(tracks.column("db"), { floor: 2, stepSec: STEP_SEC });
        return heard(tracks, "singing", { open: 0.4, keep: 0.25, leastSec: 1 }).flatMap((event) => {
            const { from, to, peak, top, lengthSec } = event;
            const loud = highestIn(loudness, from, to) ?? 0;
            const isVoice =
                (meanIn(tracks.column("music"), from, to) ?? 1) <= MOST_MUSIC &&
                (meanIn(tracks.column("voiced"), from, to) ?? 0) >= LEAST_VOICED;

            if (loud < LEAST_LOUD_Z || !isVoice) {
                return [];
            }

            const whose = whoseVoice(input, from * STEP_SEC, to * STEP_SEC);
            const score = 0.4 * top + 0.4 * clamp(loud / FULL_LOUD_Z) + 0.2 * clamp(lengthSec / 4);
            return [
                {
                    fromSec: from * STEP_SEC,
                    toSec: to * STEP_SEC,
                    peakSec: peak * STEP_SEC,
                    score: round(clamp(score) * shareOf(whose)),
                    sure: round(clamp(0.3 + 0.6 * top)),
                    say: sayWhose(whose, `holds a tone for ${round(lengthSec, 10)} s`),
                },
            ];
        });
    }
}
