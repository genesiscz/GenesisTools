import { forSeconds, HeardSignal } from "./heard-signal";
import type { HeardEvent } from "./voice-usual";

/** Crying, or a whine that is played for it. */
export class CrySignal extends HeardSignal {
    readonly id = "cry";
    readonly title = "Crying";
    readonly group = "voice";
    readonly reason = "quiet";
    readonly column = "crying";
    readonly words = { noun: "sob", phrase: "somebody cries", none: "nobody cries" };
    override readonly offBecause =
        "none of its ten strongest was somebody who cries: they were animals of a game and a siren";

    say({ lengthSec }: HeardEvent): string {
        return `somebody cries ${forSeconds(lengthSec)}`;
    }
}
