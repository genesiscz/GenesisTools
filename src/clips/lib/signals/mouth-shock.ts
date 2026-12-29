import { FACE_FLOOR } from "./face-evidence";
import { faceSpans } from "./face-spans";
import { seenEvents } from "./seen-events";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** His mouth opens wide and stays open. Speech opens it as wide, but closes it again within a quarter of a second. */
export class MouthShockSignal extends ClipSignal {
    readonly id = "mouth-shock";
    readonly title = "Mouth open in shock";
    readonly group = "face";
    readonly reason = "shout";
    readonly needs = ["webcam"] as const;
    readonly words = { noun: "open mouth", phrase: "his mouth stays wide open", none: "his mouth never stays open" };
    override readonly offBecause = "one of its ten strongest was an open mouth; once he drinks";

    measure({ picture }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        const events = seenEvents({
            picture,
            value: ({ seen }) => (seen ? picture.z({ seen, key: "mouthGap", floor: FACE_FLOOR.mouthGap }) : null),
            open: 4,
            keep: 2.5,
            leastSec: 0.6,
            gapSec: 0.25,
            endsUnderKeep: true,
        });
        return faceSpans(
            // One picture alone cannot show that the mouth stayed open.
            events.filter(({ isClose }) => isClose),
            { fullZ: 9, fullSec: 2, say: (seconds) => `his mouth stays wide open${seconds}` }
        );
    }
}
