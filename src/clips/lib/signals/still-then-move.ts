import { movementOf, stirIn } from "./movement";
import { round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

const STILL_SEC = 3;
/** Under this share of his usual movement he sits like a stone. */
const STILL_SHARE = 0.6;

/** He sits quite still, and then he does not: the moment in which he understands what happened. */
export class StillThenMoveSignal extends ClipSignal {
    readonly id = "still-then-move";
    readonly title = "Still, and then not";
    readonly group = "body";
    readonly reason = "quiet";
    readonly needs = ["webcam"] as const;
    readonly words = {
        noun: "start out of stillness",
        phrase: "he sits quite still and then starts",
        none: "he never sits quite still before he moves",
    };
    override readonly after = ["jump"];

    measure({ picture, of }: SignalInput): SignalSpan[] {
        if (!picture) {
            return [];
        }

        const { looks, usual } = movementOf(picture);
        return of("jump").flatMap((jump) => {
            const look = looks.find(
                (moves) => moves[0].atSec <= jump.fromSec && moves[moves.length - 1].atSec >= jump.fromSec
            );
            const isLong = look !== undefined && look[0].atSec <= jump.fromSec - STILL_SEC;
            const before = isLong ? stirIn(look, jump.fromSec - STILL_SEC, jump.fromSec - 0.2) : null;
            return before !== null && before <= STILL_SHARE * usual
                ? [
                      {
                          fromSec: jump.fromSec - STILL_SEC,
                          toSec: jump.toSec,
                          peakSec: jump.peakSec,
                          score: round(0.3 + 0.7 * jump.score),
                          sure: 0.65,
                          say: "he sits quite still, and then he moves all at once",
                      },
                  ]
                : [];
        });
    }
}
