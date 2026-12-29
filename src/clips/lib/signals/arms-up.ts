import { faceSpans } from "./face-spans";
import { seenEvents } from "./seen-events";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** In heights of his face above its middle; 0.5 is his forehead. */
const ABOVE_HEAD = 0.9;

/** A hand goes up over his forehead: to the head in despair, or into the air. */
export class ArmsUpSignal extends ClipSignal {
    readonly id = "arms-up";
    readonly title = "A hand goes up";
    readonly group = "body";
    readonly reason = "shout";
    readonly needs = ["webcam"] as const;
    override readonly weight = 5;
    readonly words = {
        noun: "raised hand",
        phrase: "his hand goes up to his head",
        none: "his hands stay down",
    };

    measure({ picture }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        // A hand that lies on the head is as high, and belongs to the signal of the hand on the face.
        return faceSpans(
            seenEvents({
                picture,
                value: ({ frame }) => ((frame.handOnFace ?? 0) < 0.3 ? (frame.handHigh ?? null) : null),
                open: ABOVE_HEAD,
                keep: 0.6,
                leastSec: 0.3,
            }),
            { fullZ: 1.8, fullSec: 2, say: () => "his hand goes up" }
        );
    }
}
