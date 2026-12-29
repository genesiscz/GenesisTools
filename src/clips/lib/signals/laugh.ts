import { faceEvidence } from "./face-evidence";
import { clamp, round } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";
import { effortIn, heard } from "./voice-usual";
import { VOICE_ASKS, whoseVoice } from "./whose-voice";

/** A laugh that is heard. When his face was looked at, it says whether it is his: a film that he watches laughs too. */
export class LaughSignal extends ClipSignal {
    readonly id = "laugh";
    readonly title = "Laughs";
    readonly group = "voice";
    readonly reason = "laugh";
    readonly needs = ["sound"] as const;
    readonly words = { noun: "laugh", phrase: "he laughs", none: "nobody laughs" };
    override readonly weight = 6;

    override readonly after = VOICE_ASKS;

    measure(input: SignalInput): SignalSpan[] {
        const { tracks, picture } = input;

        if (!tracks) {
            return [];
        }

        return heard(tracks, "laughter").map(({ from, to, peak, top, lengthSec }) => {
            const [fromSec, toSec] = [from * STEP_SEC, to * STEP_SEC];
            const effort = effortIn(tracks, from, to);
            const face = faceEvidence({ picture, fromSec: fromSec - 0.5, toSec: toSec + 0.5 });
            const laughs = face.count >= 3 && ((face.smile ?? 0) >= 1.2 || (face.mouth ?? 0) >= 2);
            // Calm is what both comparisons say; without them this laugh is one that nobody saw.
            const isSeen = laughs || (face.count >= 3 && face.smile !== null && face.mouth !== null);
            const isFilm = !laughs && whoseVoice(input, fromSec, toSec) === "film";
            const score = clamp(0.5 * top + 0.3 * clamp(lengthSec / 5) + 0.2 * Math.max(effort.loud, effort.pitch));
            const seconds = `for ${round(lengthSec, 10)} s`;
            return {
                fromSec,
                toSec,
                peakSec: peak * STEP_SEC,
                score: round((isSeen && !laughs) || isFilm ? score * 0.4 : score),
                sure: laughs ? 0.9 : isSeen ? 0.25 : 0.55,
                isHis: laughs,
                say: laughs
                    ? `he laughs ${seconds}, and his face shows it`
                    : isFilm
                      ? `somebody laughs ${seconds} in what he watches`
                      : isSeen
                        ? `somebody laughs ${seconds}, but his face stays calm`
                        : `somebody laughs ${seconds}`,
            };
        });
    }
}
