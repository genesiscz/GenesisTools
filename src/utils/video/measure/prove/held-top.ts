import { median } from "@genesiscz/utils/math";
import type { Span } from "../channel";

/** The time that a tone is held, as in the rule of the detector. */
const HELD_SEC = 0.1;
/** Electrodes lose a soft tone that the microphone still hears, and a room holds it, so half of that time is enough here. */
const HELD_SHARE = 0.5;
/** A value of a pitch finder stands for the sound around it, so a tone at the edge of a span reaches so far over it. */
const EDGE_SEC = 0.05;

/** The highest pitch that a known contour holds in a span; 0 where it holds none. NaN: no tone. */
export function heldTop(
    { stepSec, values }: { stepSec: number; values: Float64Array },
    { fromSec, toSec }: Span
): number {
    const size = Math.round(HELD_SEC / stepSec);
    let top = 0;

    for (
        let i = Math.max(0, Math.floor((fromSec - EDGE_SEC) / stepSec));
        i + size <= (toSec + EDGE_SEC) / stepSec;
        i++
    ) {
        const tones = Array.from(values.subarray(i, i + size)).filter((value) => !Number.isNaN(value));

        if (tones.length >= HELD_SHARE * size) {
            top = Math.max(top, median(tones) ?? 0);
        }
    }

    return top;
}
