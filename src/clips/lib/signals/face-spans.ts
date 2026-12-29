import type { SeenEvent } from "./seen-events";
import { clamp, round } from "./series";
import type { SignalSpan } from "./types";

/** What was seen of him as moments. A key frame that stands alone is a hint and no proof. */
export function faceSpans(
    events: readonly SeenEvent[],
    {
        fullZ,
        fullSec,
        say,
    }: {
        /** A value this high, and a length of this many seconds, have the full score. */
        fullZ: number;
        fullSec: number;
        /** Gets " for 4 s", or nothing when only one picture was seen. */
        say: (seconds: string) => string;
    }
): SignalSpan[] {
    return events.map(({ fromSec, toSec, peakSec, top, frames, isClose }) => {
        const endSec = Math.max(toSec, fromSec + 0.5);
        const lengthSec = endSec - fromSec;
        return {
            fromSec,
            toSec: endSec,
            peakSec,
            score: round(clamp(0.65 * clamp(top / fullZ) + 0.35 * (isClose ? clamp(lengthSec / fullSec) : 0.3))),
            sure: isClose ? round(clamp(0.6 + 0.04 * frames, 0, 0.9)) : 0.45,
            say: say(isClose ? ` for ${round(lengthSec, 10)} s` : ""),
        };
    });
}
