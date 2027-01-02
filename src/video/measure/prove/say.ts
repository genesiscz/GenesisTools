import { LEAST_INSIDE, type ProofRow, type Share } from "@genesiscz/utils/video/measure/prove/rows";
import { missOf, type Trial } from "@genesiscz/utils/video/measure/prove/trial";
import type { TruthRow } from "@genesiscz/utils/video/measure/prove/truth";
import { QUANTITIES } from "@genesiscz/utils/video/measure/quantity";

const percent = (share: number): string => `${Math.round(100 * share)}%`;
const sayShare = (share: Share | null): string =>
    share ? `${percent(share.share)} (${percent(share.low)} to ${percent(share.high)})` : "";

/** One digit more than the product shows, because a mistake is smaller than a value. */
const sayMiss = (miss: number | null, quantity: ProofRow["quantity"]): string =>
    miss === null || quantity === null
        ? ""
        : `${miss.toFixed(QUANTITIES[quantity].digits + 1)} ${QUANTITIES[quantity].unit}`;

export const PROOF_HEADERS = [
    "Condition",
    "People",
    "Known",
    "Found",
    "Cannot say",
    "Made up, an hour",
    "Middle miss",
    "19 of 20 under",
    "Inside its own error",
] as const;

/** One row for a terminal. An exclamation mark stands where a reading keeps less than it promises. */
export const proofCells = (row: ProofRow): string[] => [
    `${row.condition}${row.isKeptBack ? ", kept back" : ""}`,
    String(row.people),
    String(row.known),
    sayShare(row.found),
    row.cannotSay > 0 ? percent(row.cannotSay / row.known) : "",
    row.wrong > 0 ? (row.wrong / row.hours).toFixed(1) : "none",
    sayMiss(row.middleMiss, row.quantity),
    sayMiss(row.farMiss, row.quantity),
    `${sayShare(row.inside)}${row.inside && row.inside.share < LEAST_INSIDE ? " !" : ""}`,
];

export const TRUTH_HEADERS = [
    "",
    "Lies",
    "Truths",
    "People",
    "Says something",
    "Right side",
    "Lie above truth",
] as const;

/** Chance is 50% in the last two columns. */
export const truthCells = (row: TruthRow): string[] => [
    row.what,
    String(row.lies),
    String(row.truths),
    String(row.people),
    percent(row.said),
    sayShare(row.right),
    sayShare(row.above),
];

/** One mistake, with the place to look at. */
export function sayMistake(trial: Trial): string {
    const { detector, condition, material, person, atSec, known, told } = trial;
    const where = `${detector}, ${condition}, ${material}${material.includes(person) ? "" : `, ${person}`}, ${atSec.toFixed(2)} s`;
    const miss = missOf(trial);

    if (told.answer === "cannot say") {
        return `${where}: cannot say, because ${told.because}`;
    }

    if (told.answer === "missed") {
        return `${where}: it is there and was not found`;
    }

    return known === null || miss === null
        ? `${where}: ${Number(told.value.toPrecision(4))} was told and is not there`
        : `${where}: told ${Number(told.value.toPrecision(4))}, known ${Number(known.value?.toPrecision(4))}`;
}
