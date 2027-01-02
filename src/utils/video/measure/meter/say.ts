import { sentence } from "../say";
import { scienceOf } from "../science";
import type { Meter, Share, Tested } from "./lean";
import { LEAST_KNOWN } from "./truth";

/** Stands beside every meter, on the screen, in the film and in a file. */
export const METER_MEANS =
    "This is not the chance that somebody lies. It says how far this moment stands from the same person's other moments, in clues that differ a little between lies and truths over many people. A nervous honest person scores the same.";

/** A find needs less than this from chance. */
const FIND = 0.05;

export interface MeterRow {
    /** "1.3 times more expected in a lie than in a truth", "open", or "cannot say". */
    title: string;
    /** 0..100 for the picture of the meter; null when there is no point to draw. */
    value: number | null;
    low: number | null;
    high: number | null;
    /** What is open and what chance explains, one sentence each. */
    lines: string[];
    /** What is known about the meter itself: the same for every moment, so a page says it once. */
    tested: string;
    shares: Array<{
        clue: string;
        title: string;
        counts: boolean;
        leans: "towards" | "away" | "nothing";
        /** The same in words, or that it counts for nothing. */
        says: string;
        part: number;
        because: string;
    }>;
    means: string;
}

function sayTested({ moments, people, hitRate }: Tested): string {
    if (hitRate) {
        const percent = (share: number) => `${Math.round(100 * share)}%`;
        return `Tested on ${moments} moments of ${people} people whose truth is known: right in ${percent(hitRate.value)} of them (${percent(hitRate.low)} to ${percent(hitRate.high)}).`;
    }

    const need = `${LEAST_KNOWN.lies} lies and ${LEAST_KNOWN.truths} truths of ${LEAST_KNOWN.people} people`;
    return `Not tested: ${moments} moments with a known truth are saved, and it needs ${need}.`;
}

function sayChance(highestByChance: number): string {
    if (highestByChance < FIND) {
        return "Chance alone makes the highest moment of a video stand this high in fewer than 1 of 20 videos.";
    }

    return `Chance alone makes the highest moment of a video stand this high in ${Math.max(1, Math.round(100 * highestByChance))} of 100 videos, so it is no find.`;
}

/** Times more, as a person says it; a step of 0.05 is under what this meter can tell. */
function sayRatio(ratio: number): string {
    const times = ratio >= 1 ? ratio : 1 / ratio;

    if (times < 1.05) {
        return "as expected in a lie as in a truth";
    }

    return `${times.toFixed(1)} times ${ratio >= 1 ? "more" : "less"} expected in a lie than in a truth`;
}

const SIDES = { towards: "leans towards a lie", away: "leans away from a lie" } as const;

function shareRow({ clue, leans, counts, isUsual, because }: Share, most: number): MeterRow["shares"][number] {
    const side = !counts || isUsual || leans === 0 ? null : leans > 0 ? "towards" : "away";
    return {
        clue,
        title: scienceOf(clue).title,
        counts,
        leans: side ?? "nothing",
        says: side ? SIDES[side] : counts ? "as usual for this speaker" : "counts for nothing",
        part: side && most > 0 ? Math.abs(leans) / most : 0,
        because,
    };
}

/** All texts of a meter, so that the terminal, the window, the film and a report say the same. */
export function meterRow(meter: Meter): MeterRow {
    const most = Math.max(0, ...meter.shares.map(({ leans }) => Math.abs(leans)));
    const shared = {
        shares: meter.shares.map((share) => shareRow(share, most)),
        means: METER_MEANS,
        tested: sayTested(meter.tested),
    };

    switch (meter.state) {
        case "cannot-say":
            return {
                title: "cannot say",
                value: null,
                low: null,
                high: null,
                lines: [sentence(`${meter.because}.`)],
                ...shared,
            };
        case "open": {
            const low = Math.round(meter.low);
            const high = Math.round(meter.high);
            const range = `Somewhere from ${low} to ${high}, where 50 says nothing. ${meter.because}.`;
            return {
                title: "open until a person answers the questions",
                value: null,
                low,
                high,
                lines: [range],
                ...shared,
            };
        }
        case "leans": {
            const [value, low, high] = [meter.value, meter.low, meter.high].map(Math.round);
            const where = `The meter stands at ${value} (${low} to ${high}), where 50 says nothing.`;
            return {
                // A range on both sides of 50 holds a lean to either side, so no number of times may stand in the title.
                title:
                    meter.low < 50 && meter.high > 50 ? "no clear lean to a lie or to a truth" : sayRatio(meter.ratio),
                value,
                low,
                high,
                lines: [where, sayChance(meter.highestByChance)],
                ...shared,
            };
        }
    }
}
