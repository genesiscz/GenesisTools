import { clamp, round } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

const LEAST_LAUGH = 0.4;
const LEAST_SEC = 4;
const FULL_SEC = 12;
/** The laugh starts at most this long after the silence. */
const WITHIN_SEC = 1.5;

/** Nobody says a word for a while, and then he bursts out laughing: the joke that needed a second to land. */
export class LaughAfterSilenceSignal extends ClipSignal {
    readonly id = "laugh-after-silence";
    readonly title = "A laugh after a silence";
    readonly group = "voice";
    readonly reason = "laugh";
    readonly needs = ["sound"] as const;
    override readonly weight = 3;
    readonly words = {
        noun: "laugh after a silence",
        phrase: "nobody says a word, and then he laughs",
        none: "no laugh breaks a silence",
    };
    override readonly after = ["laugh"];

    measure({ tracks, of }: SignalInput): SignalSpan[] {
        if (!tracks) {
            return [];
        }

        const speech = tracks.column("speech");
        const laughter = tracks.column("laughter");
        const isSilent = (i: number) => speech[i] < 0.3 && laughter[i] < 0.2;

        return of("laugh").flatMap((laugh) => {
            if (laugh.score < LEAST_LAUGH) {
                return [];
            }

            let to = tracks.step(laugh.fromSec);
            const earliest = to - WITHIN_SEC / STEP_SEC;

            while (to > earliest && !isSilent(to)) {
                to--;
            }

            let from = to;

            while (from > 0 && isSilent(from - 1)) {
                from--;
            }

            // The walk back stops on the last silent sample, which is a part of the silence too.
            const end = isSilent(to) ? to + 1 : to;
            const lengthSec = (end - from) * STEP_SEC;
            return lengthSec >= LEAST_SEC
                ? [
                      {
                          fromSec: from * STEP_SEC,
                          toSec: laugh.toSec,
                          peakSec: laugh.peakSec,
                          score: round(clamp(0.6 * laugh.score + 0.4 * clamp(lengthSec / FULL_SEC))),
                          sure: laugh.sure,
                          say: `nobody says a word for ${Math.round(lengthSec)} s, and then he laughs`,
                      },
                  ]
                : [];
        });
    }
}
