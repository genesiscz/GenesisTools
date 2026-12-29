import { clamp, round } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";
import { effortIn, heard } from "./voice-usual";
import { sayWhose, shareOf, VOICE_ASKS, whoseVoice } from "./whose-voice";

/** A shout: the classifier hears one, and the voice is louder, brighter or higher than his own usual. */
export class ShoutSignal extends ClipSignal {
    readonly id = "shout";
    readonly title = "Shouts";
    readonly group = "voice";
    readonly reason = "shout";
    readonly needs = ["sound"] as const;
    readonly words = { noun: "shout", phrase: "somebody shouts", none: "nobody shouts" };
    override readonly weight = 3;

    override readonly after = VOICE_ASKS;

    measure(input: SignalInput): SignalSpan[] {
        const { tracks } = input;

        if (!tracks) {
            return [];
        }

        return heard(tracks, "shouting", { gapSec: 1 }).map(({ from, to, peak, top }) => {
            const { loud, bright, pitch, db } = effortIn(tracks, from, to);
            const effort = (loud + bright + pitch) / 3;
            const whose = whoseVoice(input, from * STEP_SEC, to * STEP_SEC);
            const score = clamp(0.5 * top + 0.5 * effort);
            const louder = db !== null && db >= 3 ? `, ${db} dB over his usual` : "";
            return {
                fromSec: from * STEP_SEC,
                toSec: to * STEP_SEC,
                peakSec: peak * STEP_SEC,
                score: round(score * shareOf(whose)),
                sure: round(clamp(0.4 + 0.4 * top + (effort >= 0.4 ? 0.2 : 0))),
                say: `${sayWhose(whose, "shouts")}${shareOf(whose) === 1 ? louder : ""}`,
            };
        });
    }
}
