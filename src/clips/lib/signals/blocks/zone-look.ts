import { eventsOf } from "../series";
import { STEP_SEC, type ZoneColumn } from "../tracks";
import { ClipSignal, type ScreenZone, type SignalInput, type SignalNeed, type SignalSpan } from "../types";

/** The least and the most of a number, both included; one of them can stay out. */
export type Range = { least?: number; most?: number };

/**
 * What a zone looks like while the thing happens. `light` is 0..255, `color` the distance from grey (0 is grey, 40 is
 * colourful), `dark` and `white` the share of black and of white points, 0..1.
 */
export type Look = Partial<Record<ZoneColumn, Range>>;

/** The game looks different for a while: grey while he is dead, black while it loads, white in an explosion. */
export abstract class ZoneLookSignal extends ClipSignal {
    override readonly group = "game" as const;
    override readonly reason = "game" as const;
    override readonly needs: readonly SignalNeed[] = ["picture"];
    abstract readonly zone: ScreenZone;
    abstract readonly look: Look;
    /** Shorter or longer than this is something else: a menu, a loading screen. */
    abstract readonly lastingSec: { least: number; most: number };
    /** Two of them that are closer than this are one. */
    readonly gapSec: number = 1;
    readonly score: number = 0.7;
    abstract say(lengthSec: number): string;

    override get zones(): readonly ScreenZone[] {
        return [this.zone];
    }

    measure({ tracks }: SignalInput): SignalSpan[] {
        if (!tracks) {
            return [];
        }

        const rules = Object.entries(this.look).map(([name, range]) => ({
            values: tracks.zone(this.zone.id, name as ZoneColumn),
            least: range.least ?? Number.NEGATIVE_INFINITY,
            most: range.most ?? Number.POSITIVE_INFINITY,
        }));
        const holds = Array.from({ length: tracks.length }, (_, i) =>
            rules.every(({ values, least, most }) => values[i] >= least && values[i] <= most) ? 1 : 0
        );
        return eventsOf(holds, { open: 1, keep: 1, gap: Math.round(this.gapSec / STEP_SEC) })
            .map(({ from, to }) => ({ fromSec: from * STEP_SEC, toSec: to * STEP_SEC }))
            .filter(({ fromSec, toSec }) => {
                const length = toSec - fromSec;
                return length >= this.lastingSec.least && length <= this.lastingSec.most;
            })
            .map(({ fromSec, toSec }) => ({
                fromSec,
                toSec,
                peakSec: fromSec,
                score: this.score,
                sure: 0.8,
                say: this.say(toSec - fromSec),
            }));
    }
}
