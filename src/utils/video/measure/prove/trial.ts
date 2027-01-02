import type { Span } from "../channel";
import type { Reading } from "../reading";

/** made: a signal whose value we chose. reference: real material, with a value that somebody else measured or marked. */
export type Source = "made" | "reference";

/** A thing that is in the material for sure. */
export interface Known extends Span {
    /** In the unit of the detector; null when only its place is known, such as a laugh. */
    value: number | null;
}

/** One piece of material through one detector. */
export interface Shown {
    detector: string;
    /** What was done to the material: "a clean recording", "noise 20 dB under the voice". */
    condition: string;
    source: Source;
    /** Whose voice, face or thing. Rows count people, because ten pieces of one person are alike. */
    person: string;
    material: string;
    seconds: number;
    /** Nobody reads its mistakes one by one, so a repair cannot be made for it. It is only counted. */
    isKeptBack: boolean;
    known: readonly Known[];
    /** Places where nobody can say whether it is there: what is told of them counts neither way. */
    unsure?: readonly Span[];
    readings: readonly Reading[];
    /** Why the detector read nothing at all: the gate closed, or a part was missing. */
    refused?: string;
}

export type Told =
    | { answer: "value"; value: number; plus: number | null; minus: number | null }
    | { answer: "cannot say"; because: string }
    /** It was there, and nothing was told of it. */
    | { answer: "missed" };

/** A known thing beside what was told of it, or something that was told and is not there. */
export interface Trial extends Pick<Shown, "detector" | "condition" | "source" | "person" | "material" | "isKeptBack"> {
    atSec: number;
    known: Known | null;
    told: Told;
    reading: string | null;
}

/** A place told a little beside the known one is still that one: the edges of a sound are soft. */
const BESIDE_SEC = 0.25;

const overlapOf = (known: Span, { when }: Reading): number =>
    Math.min(known.toSec, when.toSec) - Math.max(known.fromSec, when.fromSec);

const isBeside = (known: Span, reading: Reading): boolean => overlapOf(known, reading) > -BESIDE_SEC;

function toldOf({ outcome }: Reading): Told {
    if (outcome.state === "inconclusive") {
        return { answer: "cannot say", because: outcome.because };
    }

    const { value, error } = outcome;
    return "unknown" in error
        ? { answer: "value", value, plus: null, minus: null }
        : { answer: "value", value, plus: error.plus, minus: error.minus };
}

/**
 * Joins each known thing with the reading that lies on most of it; what is left over on either side is a mistake. Each
 * reading has one thing, except where only the place is known: two laughs may be found as one, and one as two.
 */
export function trialsOf({ known, unsure = [], readings, refused, ...shown }: Shown): Trial[] {
    const shared = {
        detector: shown.detector,
        condition: shown.condition,
        source: shown.source,
        person: shown.person,
        material: shown.material,
        isKeptBack: shown.isKeptBack,
    };
    const pairs = known
        .flatMap((thing, k) => readings.map((reading, r) => ({ k, r, overlap: overlapOf(thing, reading) })))
        .filter(({ k, r }) => isBeside(known[k], readings[r]))
        .sort((a, b) => b.overlap - a.overlap);
    const readingOf = new Map<number, number>();
    const taken = new Set<number>();

    for (const { k, r } of pairs) {
        if (!readingOf.has(k) && !taken.has(r)) {
            readingOf.set(k, r);
            taken.add(r);
        }
    }

    const there = known.map((thing, k): Trial => {
        const sameFind = thing.value === null ? readings.find((one) => isBeside(thing, one)) : undefined;
        const reading = readings[readingOf.get(k) ?? -1] ?? sameFind;
        const none: Told = refused === undefined ? { answer: "missed" } : { answer: "cannot say", because: refused };
        return {
            ...shared,
            atSec: thing.fromSec,
            known: thing,
            told: reading ? toldOf(reading) : none,
            reading: reading?.id ?? null,
        };
    });
    const wrong = readings.flatMap((reading, r): Trial[] => {
        const told = toldOf(reading);
        const places = [...unsure, ...known.filter(({ value }) => value === null)];
        return taken.has(r) || told.answer !== "value" || places.some((place) => isBeside(place, reading))
            ? []
            : [{ ...shared, atSec: reading.when.peakSec, known: null, told, reading: reading.id }];
    });
    return [...there, ...wrong];
}

/** How far a told value is from the known one; null when one of them is missing. */
export function missOf({ known, told }: Trial): number | null {
    return known === null || known.value === null || told.answer !== "value" ? null : told.value - known.value;
}

/** Whether the known value lies inside the error that the reading itself states; null when it states none. */
export function isInside(trial: Trial): boolean | null {
    const miss = missOf(trial);

    if (miss === null || trial.told.answer !== "value" || trial.told.plus === null || trial.told.minus === null) {
        return null;
    }

    // The value is "miss" over the known one, so the known one lies that far under it.
    return miss <= trial.told.minus + 1e-9 && -miss <= trial.told.plus + 1e-9;
}
