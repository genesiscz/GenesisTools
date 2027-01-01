import { forSeconds, HeardSignal } from "./heard-signal";
import type { HeardEvent } from "./voice-usual";

/** Several people talk at once: a quarrel, or a call that gets loud. */
export class OverlapSignal extends HeardSignal {
    readonly id = "overlap";
    readonly title = "Several talk at once";
    readonly group = "voice";
    readonly reason = "said";
    readonly column = "babble";
    readonly words = {
        noun: "mix of voices",
        phrase: "several people talk at once",
        none: "nobody talks over the others",
    };
    override readonly offBecause =
        "none of its four strongest was people who talk at once: they were animals of a game";
    override readonly opens = { open: 0.3, keep: 0.15, gapSec: 1.5, leastSec: 1 };
    override readonly fullSec = 8;

    say({ lengthSec }: HeardEvent): string {
        return `several people talk at once ${forSeconds(lengthSec)}`;
    }
}
