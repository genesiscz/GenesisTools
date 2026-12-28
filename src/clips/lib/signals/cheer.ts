import { forSeconds, HeardSignal } from "./heard-signal";
import type { HeardEvent } from "./voice-usual";

/** Several people cheer or clap: in the room, in the call or in the game. */
export class CheerSignal extends HeardSignal {
    readonly id = "cheer";
    readonly title = "Cheers and applause";
    readonly group = "voice";
    readonly reason = "shout";
    readonly column = "cheer";
    readonly words = { noun: "cheer", phrase: "people cheer or clap", none: "nobody cheers" };
    override readonly offBecause = "two of its eight strongest were a crowd or applause";

    say({ lengthSec }: HeardEvent): string {
        return `people cheer or clap ${forSeconds(lengthSec)}`;
    }
}
