import { smileOf } from "./face-evidence";
import { faceSpans } from "./face-spans";
import { seenEvents } from "./seen-events";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

const TOUCHES = 0.3;

/** The corners of his mouth go apart and up, more than they usually do. */
export class SmileSignal extends ClipSignal {
    readonly id = "smile";
    readonly title = "Smiles";
    readonly group = "face";
    readonly reason = "laugh";
    readonly needs = ["webcam"] as const;
    override readonly weight = 6;
    readonly words = { noun: "smile", phrase: "he smiles", none: "he never smiles" };

    measure({ picture }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        return faceSpans(
            // A hand on the cheek pulls the corner of the mouth up.
            seenEvents(
                picture,
                ({ frame, seen }) => (seen && (frame.handOnFace ?? 0) < TOUCHES ? smileOf(picture, seen) : null),
                {
                    open: 2,
                    keep: 1.2,
                    leastSec: 0.6,
                }
            ),
            { fullZ: 6, fullSec: 6, say: (seconds) => `he smiles${seconds}` }
        );
    }
}
