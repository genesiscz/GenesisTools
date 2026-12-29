import { faceSpans } from "./face-spans";
import { seenEvents } from "./seen-events";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** So much larger than usual his face has to be, whatever his usual spread is. */
const LEAST_GROWTH = 1.18;

/** His face grows: he leans to the screen because he wants to see it. */
export class LeanInSignal extends ClipSignal {
    readonly id = "lean-in";
    readonly title = "Leans to the screen";
    readonly group = "body";
    readonly reason = "quiet";
    readonly needs = ["webcam"] as const;
    readonly words = { noun: "lean to the screen", phrase: "he leans to the screen", none: "he never leans in" };
    override readonly offBecause =
        "three of its ten strongest were a lean to the screen; a larger webcam window looks the same";

    measure({ picture }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        return faceSpans(
            seenEvents({
                picture,
                value: ({ seen }) => {
                    const { usual } = seen ? picture.usual("size", seen.home) : { usual: 0 };
                    const isLarger = seen !== null && seen.face.box.height >= LEAST_GROWTH * usual;
                    return isLarger ? picture.z({ seen, key: "size", floor: 0.05 * usual }) : null;
                },
                open: 2.5,
                keep: 1.8,
                leastSec: 0.8,
            }),
            { fullZ: 8, fullSec: 4, say: (seconds) => `he leans to the screen${seconds}` }
        );
    }
}
