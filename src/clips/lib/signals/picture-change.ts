import { eventsOf, highestIn, round } from "./series";
import { STEP_SEC } from "./tracks";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** An explosion or a flash fills much of the picture with white, and for a moment only. */
const FLASH = { white: 0.35, rise: 0.25, mostSec: 3 };
/** A black picture that lasts longer is a loading screen or the end of the stream. */
const BLACK = { dark: 0.92, leastSec: 0.5, mostSec: 6 };
/** Black pictures that come one after the other are a film or a menu and no event. */
const APART_SEC = 60;

/** The whole picture goes white or black at once: an explosion, a flash, a knock-out. */
export class PictureChangeSignal extends ClipSignal {
    readonly id = "picture-change";
    readonly title = "The picture flashes or goes black";
    readonly group = "game";
    readonly reason = "game";
    readonly needs = ["glance"] as const;
    readonly words = {
        noun: "flash or black picture",
        phrase: "the picture flashes or goes black",
        none: "the picture never flashes or goes black",
    };

    measure({ tracks }: SignalInput): SignalSpan[] {
        if (!tracks?.has("light")) {
            return [];
        }

        const white = tracks.column("white");
        const dark = tracks.column("dark");
        const flashes = eventsOf(white, { open: FLASH.white, keep: FLASH.white * 0.7, gap: 1 }).flatMap(
            ({ from, to, peak, top }): SignalSpan[] => {
                const before = highestIn(white, from - 6, from - 1) ?? 1;
                const isShort = (to - from) * STEP_SEC <= FLASH.mostSec;
                return isShort && top - before >= FLASH.rise
                    ? [
                          {
                              fromSec: from * STEP_SEC,
                              toSec: to * STEP_SEC,
                              peakSec: peak * STEP_SEC,
                              score: round(Math.min(1, 0.3 + top)),
                              sure: 0.7,
                              say: "the picture flashes white",
                          },
                      ]
                    : [];
            }
        );
        const blacks = eventsOf(dark, { open: BLACK.dark, keep: BLACK.dark, gap: 1 })
            .map(({ from, to }) => ({ fromSec: from * STEP_SEC, toSec: to * STEP_SEC }))
            .filter(({ fromSec, toSec }) => toSec - fromSec >= BLACK.leastSec && toSec - fromSec <= BLACK.mostSec);
        const alone = blacks.filter(({ fromSec }) =>
            blacks.every((other) => other.fromSec === fromSec || Math.abs(other.fromSec - fromSec) >= APART_SEC)
        );
        return [
            ...flashes,
            ...alone.map((span) => ({
                ...span,
                peakSec: span.fromSec,
                score: 0.45,
                sure: 0.7,
                say: `the picture is black for ${round(span.toSec - span.fromSec, 10)} s`,
            })),
        ];
    }
}
