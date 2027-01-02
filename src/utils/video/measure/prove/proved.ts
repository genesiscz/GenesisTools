import { QUANTITIES } from "../quantity";
import proved from "./proved.json";
import { LEAST_INSIDE, type ProofRow } from "./rows";
import { type ProofTable, proofTableSchema } from "./table";

/** The table that the product speaks from, and that a new run is compared with. `prove --keep` writes it. */
export const PROVED: ProofTable = proofTableSchema.parse(proved);

const percent = (share: number): string => `${Math.round(100 * share)}%`;
const sayLong = (hours: number): string => {
    const minutes = Math.max(1, Math.round(60 * hours));
    return minutes < 120 ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : `${hours.toFixed(1)} hours`;
};
const both = (items: readonly string[]): string =>
    items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

/** What one row says, in a few words that fit after the name of the material. */
function sayRow({ quantity, middleMiss, farMiss, inside, found, wrong, hours, known, cannotSay }: ProofRow): string {
    const parts: string[] = [];

    if (quantity !== null && middleMiss !== null && farMiss !== null) {
        const { digits, unit } = QUANTITIES[quantity];
        const said = (miss: number) => `${miss.toFixed(digits + 1)} ${unit}`;
        parts.push(
            `half of the values were off by less than ${said(middleMiss)}, and 19 of 20 by less than ${said(farMiss)}`
        );
    }

    if (inside) {
        parts.push(`the true value lay inside the stated error in ${percent(inside.share)}`);
    }

    if (found && (found.share < 1 || parts.length === 0)) {
        const range = `${percent(found.low)} to ${percent(found.high)}`;
        parts.push(`it found ${percent(found.share)} of what was there (${range})`);
    }

    if (wrong > 0) {
        // A rate over an hour says too much when the material lasts a minute.
        parts.push(`it made up ${wrong} in ${sayLong(hours)}`);
    } else if (middleMiss === null) {
        parts.push("it made up none");
    }

    if (cannotSay > 0) {
        parts.push(`it said "cannot say" in ${percent(cannotSay / known)}`);
    }

    return parts.join("; ");
}

/**
 * How often a detector is right, as sentences for a person: one for each kind of material, and one that names where it
 * fails. Of material with a half that was kept back, only that half speaks.
 */
export function sayProved({ id, version }: { id: string; version: number }, table: ProofTable = PROVED): string[] {
    const sets = Object.values(table.sets).filter(({ rows }) => rows.some(({ detector }) => detector === id));

    if (sets.length === 0) {
        return ["Not tested on material whose answer is known."];
    }

    return sets.flatMap(({ what, rows, versions }) => {
        const own = rows.filter(({ detector }) => detector === id);
        const kept = own.filter(({ isKeptBack }) => isKeptBack);
        const speaking = kept.length > 0 ? kept : own;
        const [plain] = speaking;
        const weak = speaking.filter(({ inside }) => inside !== null && inside.share < LEAST_INSIDE);
        return [
            `Tested on ${plain.people} ${what}, ${plain.condition}: ${sayRow(plain)}.`,
            ...(weak.length > 0
                ? [
                      `Its stated error was too small with ${both(weak.map(({ condition, inside }) => `${condition} (${percent(inside?.share ?? 0)})`))}.`,
                  ]
                : []),
            ...(versions[id] === version ? [] : ["That was an older version of the rule."]),
        ];
    });
}
