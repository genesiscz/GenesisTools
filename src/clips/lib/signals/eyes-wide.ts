import { FACE_FLOOR } from "./face-evidence";
import { faceSpans } from "./face-spans";
import { seenEvents } from "./seen-events";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** Eyes wide and brows up, together: one of them alone is a blink of the landmark model. */
export class EyesWideSignal extends ClipSignal {
    readonly id = "eyes-wide";
    readonly title = "Eyes wide";
    readonly group = "face";
    readonly reason = "shout";
    readonly needs = ["webcam"] as const;
    readonly words = {
        noun: "look with wide eyes",
        phrase: "his eyes go wide and his brows go up",
        none: "his eyes never go wide",
    };
    override readonly offBecause = "none of its ten strongest showed wide eyes: glasses and hands deceive it";

    measure({ picture }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        return faceSpans(
            seenEvents({
                picture,
                value: ({ seen }) => {
                    const eyes = seen ? picture.z({ seen, key: "eyesOpen", floor: FACE_FLOOR.eyesOpen }) : null;
                    const brows = seen ? picture.z({ seen, key: "brows", floor: FACE_FLOOR.brows }) : null;
                    return eyes === null || brows === null ? null : Math.min(eyes, brows);
                },
                open: 1.8,
                keep: 1,
                leastSec: 0.4,
            }),
            { fullZ: 5, fullSec: 2, say: () => "his eyes go wide and his brows go up" }
        );
    }
}
