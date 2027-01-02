import type { Baseline } from "./baseline";
import { byChance, standsOut } from "./chance";
import type { Subject } from "./channel";
import { DETECTORS } from "./detectors";
import { QUANTITIES, type QuantityId } from "./quantity";
import type { ErrorBar, Quality, Reading } from "./reading";

/** Every number as ready text. The terminal, the window and the film print these, and Swift formats no number. */
export interface ReadingRow {
    id: string;
    title: string;
    at: string;
    /** "208 Hz", or "inconclusive". */
    value: string;
    /** "plus or minus 2, mostly from the frame", or the sentence that says why no error is known. */
    error: string;
    /** "75% over the usual of this speaker (119 Hz)". */
    against: string | null;
    /** How many of the compared windows chance alone would put this far off. */
    chance: string | null;
    /** Further off than chance explains: worth a look, and no more than that. */
    standsOut: boolean;
    rule: string;
    basis: string;
    assumes: readonly string[];
    quality: Quality;
}

const OF: ReadonlyArray<[start: string, say: string]> = [
    ["speaker:", "this speaker"],
    ["face:", "this face"],
    ["thing:", "this thing"],
];

const sayOf = (of: Subject): string => OF.find(([start]) => of.startsWith(start))?.[1] ?? `the ${of}`;

const number = (quantity: QuantityId, value: number): string => value.toFixed(QUANTITIES[quantity].digits);

export function sayValue(quantity: QuantityId, value: number): string {
    const text = `${number(quantity, value)} ${QUANTITIES[quantity].unit}`;
    return text === "1 times" ? "1 time" : text;
}

/** An error gets one digit more when the digits of the value would print it as nothing. */
function sayError(quantity: QuantityId, error: ErrorBar): string {
    if ("unknown" in error) {
        return error.unknown;
    }

    const { digits } = QUANTITIES[quantity];
    const size = (value: number) => {
        const text = value.toFixed(digits);
        return Number(text) === 0 ? value.toPrecision(1) : text;
    };
    const plus = size(error.plus);
    const minus = size(error.minus);
    const [first, ...rest] = error.parts;
    const range = plus === minus ? `plus or minus ${plus}` : `plus ${plus}, minus ${minus}`;
    // "the frame", but "a sound that dies slowly" and "where the eyes are placed" as they are.
    const cause = /^(the|an?|where) /.test(first.from) ? first.from : `the ${first.from}`;
    return `${range}, ${rest.length > 0 ? "mostly " : ""}from ${cause}`;
}

function sayAgainst({ quantity, against, of }: Reading, baselines: readonly Baseline[]): string | null {
    const usual = against && baselines.find(({ id }) => id === against.baseline);

    if (!against || !usual) {
        return null;
    }

    const { by, digits } = QUANTITIES[quantity];
    const distance =
        against.percent === null
            ? `${Math.abs(against.difference).toFixed(digits)} ${by}`
            : `${Math.abs(against.percent).toFixed(0)}%`;
    const side = against.difference < 0 ? "under" : "over";
    const chosen = usual.chosen === "by-hand" ? ", chosen by hand" : "";
    return `${distance} ${side} the usual of ${sayOf(of)} (${sayValue(quantity, usual.middle)}${chosen})`;
}

/** Null when nothing was compared, or when it was a single value. */
function chanceOf({ against }: Reading, baselines: readonly Baseline[]): { say: string | null; standsOut: boolean } {
    const usual = against && baselines.find(({ id }) => id === against.baseline);

    if (!against || !usual || against.windows < 2) {
        return { say: null, standsOut: false };
    }

    const chance = { robustZ: against.robustZ, runs: usual.runs, windows: against.windows };
    const count = byChance(chance);
    const about = count < 0.1 ? "fewer than 0.1" : `about ${count < 10 ? count.toFixed(1) : count.toFixed(0)}`;
    return {
        say: `of ${against.windows} windows, chance alone puts ${about} this far off`,
        standsOut: standsOut(chance),
    };
}

function sayBasis({ basis }: Reading): string {
    const parts = [
        `${basis.count} ${basis.count === 1 ? "value" : "values"}`,
        ...(basis.fps === null ? [] : [`${Number(basis.fps.toFixed(1))} distinct frames a second`]),
        ...basis.because,
    ];
    return parts.join(", ");
}

export function sayTime(sec: number): string {
    // Rounded first, so that 59.96 is "1:00.0" and never "0:60.0".
    const tenths = Math.round(sec * 10);
    const rest = ((tenths % 600) / 10).toFixed(1).padStart(4, "0");
    return `${Math.floor(tenths / 600)}:${rest}`;
}

/** A value over a longer stretch has no moment of its own. */
const LONGEST_SPOT_SEC = 30;

export const sayWhen = ({ fromSec, toSec, peakSec }: Reading["when"]): string =>
    toSec - fromSec > LONGEST_SPOT_SEC ? `${sayTime(fromSec)} to ${sayTime(toSec)}` : sayTime(peakSec);

/** Two clues can measure one quantity (both of the pitch do), so a value has the name of its clue. An old file can name a clue that is gone. */
export const nameOf = ({ detector, quantity }: Pick<Reading, "detector" | "quantity">): string =>
    DETECTORS.find(({ id }) => id === detector.id)?.title ?? QUANTITIES[quantity].label;

export function rowOf(reading: Reading, baselines: readonly Baseline[]): ReadingRow {
    const { outcome, quantity } = reading;
    const isMeasured = outcome.state === "measured";
    const chance = chanceOf(reading, baselines);
    return {
        id: reading.id,
        title: nameOf(reading),
        at: sayWhen(reading.when),
        value: isMeasured ? sayValue(quantity, outcome.value) : "inconclusive",
        error: isMeasured
            ? sayError(quantity, outcome.error)
            : [outcome.because, ...(outcome.needs ? [`it needs ${outcome.needs}`] : [])].join("; "),
        against: sayAgainst(reading, baselines),
        chance: chance.say,
        standsOut: chance.standsOut,
        rule: reading.rule.say,
        basis: sayBasis(reading),
        assumes: reading.assumes,
        quality: reading.basis.quality,
    };
}

/** With a large first letter, for words that stand alone. */
export const sentence = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);
