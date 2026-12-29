import { faceSpans } from "./face-spans";
import { seenEvents } from "./seen-events";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

const TURNED = 32;
const HOLDS = 25;

/** His head turns far from where it usually points and stays there: somebody came in, or he cannot watch. */
export class LookAwaySignal extends ClipSignal {
    readonly id = "look-away";
    readonly title = "Looks away for long";
    readonly group = "face";
    readonly reason = "quiet";
    readonly needs = ["webcam"] as const;
    readonly words = {
        noun: "look away",
        phrase: "he looks away from the screen",
        none: "he never looks away for long",
    };
    override readonly offBecause = "four of its ten strongest were a look away, and none was worth a clip";

    measure({ picture }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        return faceSpans(
            seenEvents({
                picture,
                value: ({ seen }) =>
                    seen?.face.yaw === undefined
                        ? null
                        : Math.abs(seen.face.yaw - picture.usual("yaw", seen.home).usual),
                open: TURNED,
                keep: HOLDS,
                leastSec: 1.5,
            }),
            { fullZ: 60, fullSec: 5, say: (seconds) => `he looks away${seconds}` }
        );
    }
}
