import { forSeconds, HeardSignal } from "./heard-signal";
import type { HeardEvent } from "./voice-usual";

/** A sharp breath in: fright, or something that he did not expect. */
export class GaspSignal extends HeardSignal {
    readonly id = "gasp";
    readonly title = "Gasps";
    readonly group = "voice";
    readonly reason = "shout";
    readonly column = "gasp";
    readonly words = { noun: "gasp", phrase: "he gasps", none: "nobody gasps" };
    override readonly offBecause = "one of its ten strongest at most was a gasp";

    say({ lengthSec }: HeardEvent): string {
        return `he gasps ${forSeconds(lengthSec)}`;
    }
}
