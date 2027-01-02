import { clamp, round } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";
import { effortIn, heard } from "./voice-usual";
import { sayWhose, shareOf, VOICE_ASKS, whoseVoice } from "./whose-voice";

/** A scream: higher and shorter than a shout, of fright or of joy. */
export class ScreamSignal extends ClipSignal {
    readonly id = "scream";
    readonly title = "Screams";
    readonly group = "voice";
    readonly reason = "shout";
    readonly needs = ["sound"] as const;
    readonly words = { noun: "scream", phrase: "somebody screams", none: "nobody screams" };
    override readonly weight = 3;

    override readonly after = VOICE_ASKS;

    measure(input: SignalInput): SignalSpan[] {
        const { tracks } = input;

        if (!tracks) {
            return [];
        }

        return heard(tracks, "scream", { open: 0.25, keep: 0.15 }).map(({ from, to, peak, top }) => {
            const { loud, bright, pitch } = effortIn(tracks, from, to);
            const effort = Math.max(pitch, (loud + bright) / 2);
            const whose = whoseVoice(input, from * STEP_SEC, to * STEP_SEC);
            const score = clamp(0.65 * top + 0.35 * effort);
            return {
                fromSec: from * STEP_SEC,
                toSec: to * STEP_SEC,
                peakSec: peak * STEP_SEC,
                score: round(score * shareOf(whose)),
                sure: round(clamp(0.35 + 0.5 * top)),
                isHis: whose === "his",
                say: sayWhose(whose, "screams"),
            };
        });
    }
}
