import { minutesOf, type Stretch } from "./screen-state";
import { STEP_SEC, type Tracks } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/**
 * The change of the smallest picture in half a second, in grey levels. A poster has 0 and now and then 0.1 from the
 * compression; the calmest minute of four living streams had 0.2 or more.
 */
const STILL = 0.15;
const MINUTE = 60 / STEP_SEC;
/** Of a minute nearly every half second is still: a clock or a chat on the poster may move. */
const SHARE = 0.9;
const LEAST_SEC = 120;

export function stillStretches(tracks: Tracks): Stretch[] {
    const change = tracks.column("change");
    const found: Stretch[] = [];

    for (let from = 0; from + MINUTE <= change.length; from += MINUTE / 2) {
        let still = 0;

        for (let i = from; i < from + MINUTE; i++) {
            still += change[i] <= STILL ? 1 : 0;
        }

        if (still < SHARE * MINUTE) {
            continue;
        }

        const [fromSec, toSec] = [from * STEP_SEC, (from + MINUTE) * STEP_SEC];
        const last = found.at(-1);

        if (last && fromSec <= last.toSec) {
            last.toSec = toSec;
        } else {
            found.push({ fromSec, toSec });
        }
    }

    return found.filter(({ fromSec, toSec }) => toSec - fromSec >= LEAST_SEC);
}

/** One picture stands there and nobody is in it: a poster, a pause, a stream that goes on at another site. */
export class StillPictureSignal extends ClipSignal {
    readonly id = "still-picture";
    readonly title = "Only a still picture";
    readonly group = "game";
    readonly reason = "game";
    readonly needs = ["glance"] as const;
    readonly words = {
        noun: "stretch with a still picture",
        phrase: "only a still picture is shown",
        none: "the picture always moves",
    };

    measure({ tracks }: SignalInput): SignalSpan[] {
        return (tracks ? stillStretches(tracks) : []).map((stretch) => ({
            ...stretch,
            peakSec: stretch.fromSec,
            score: 1,
            sure: 0.95,
            say: `only a still picture is shown for ${minutesOf(stretch)}`,
        }));
    }
}
