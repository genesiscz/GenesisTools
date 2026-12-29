import { faceSpans } from "./face-spans";
import { handOnFaceOf, looksOf, seenEvents } from "./seen-events";
import { round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

const TOUCHES = 0.45;
const HOLDS = 0.3;
/** Who rests his head on his hand for hours says nothing with it. */
const HABIT = 0.25;
/** A hand that was seen to come up is a gesture; one that is there from the first look holds a tired head. */
const COMES_WITHIN_SEC = 2.5;
const FREE_FRAMES = 3;
const RESTS_SEC = 12;

/** A hand on the face or the head: shame, disbelief, or a laugh that he hides. */
export class HandFaceSignal extends ClipSignal {
    readonly id = "hand-face";
    readonly title = "Hand on the face";
    readonly group = "face";
    readonly reason = "laugh";
    readonly needs = ["webcam"] as const;
    override readonly weight = 4;
    readonly words = {
        noun: "hand on the face",
        phrase: "he puts a hand on his face",
        none: "his hands stay off his face",
    };

    measure({ picture }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        const events = seenEvents({
            picture,
            value: ({ frame }) => frame.handOnFace ?? null,
            open: TOUCHES,
            keep: HOLDS,
            leastSec: 0.6,
        });
        const alone = looksOf(picture)
            .filter((look) => look.length === 1)
            .flatMap(([{ frame }]) => handOnFaceOf(frame) ?? []);
        const usual = alone.filter((hand) => hand >= TOUCHES).length / Math.max(1, alone.length);
        const spans = faceSpans(events, {
            fullZ: 1,
            fullSec: 3,
            say: (seconds) => `he has a hand on his face${seconds}`,
        });
        // A frame in which nobody looked for a hand does not show a free one.
        const free = picture.frames.filter((frame) => !frame.movesOnly && (handOnFaceOf(frame) ?? HOLDS) < HOLDS);
        const comesUp = (span: SignalSpan) =>
            span.toSec - span.fromSec < RESTS_SEC &&
            free.filter(({ atSec }) => atSec < span.fromSec && atSec >= span.fromSec - COMES_WITHIN_SEC).length >=
                FREE_FRAMES;
        return spans
            .map((span) => (comesUp(span) ? span : { ...span, score: round(span.score * 0.3) }))
            .map((span) => (usual < HABIT ? span : { ...span, score: round(span.score * 0.4) }));
    }
}
