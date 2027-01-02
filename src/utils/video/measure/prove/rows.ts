import { percentile } from "@genesiscz/utils/math";
import { type Range, rangeOfShare } from "@genesiscz/utils/stats/hits";
import { z } from "zod";
import { QUANTITY_IDS, type QuantityId } from "../quantity";
import { isInside, missOf, type Shown, type Trial, trialsOf } from "./trial";

export interface Share extends Range {
    share: number;
    /** Over how many. */
    of: number;
}

/** One detector under one condition. */
export interface ProofRow {
    detector: string;
    condition: string;
    source: Shown["source"];
    isKeptBack: boolean;
    /** What the misses are measured in; null when nothing was read. */
    quantity: QuantityId | null;
    people: number;
    hours: number;
    /** Things that are there for sure. */
    known: number;
    /** Of these: a value was told, the tool said that it cannot say, and nothing was told. */
    told: number;
    cannotSay: number;
    missed: number;
    /** Told and not there. */
    wrong: number;
    /** How far the told values are from the known ones, without the sign, in the unit of the detector. */
    middleMiss: number | null;
    /** 19 of 20 are not further off than this. */
    farMiss: number | null;
    /** How often the known value lies inside the error that the reading itself states: 19 of 20 is promised. */
    inside: Share | null;
    /** Of the known things where the tool did not say that it cannot say: how many it found. */
    found: Share | null;
}

const real = z.number().finite();
const shareSchema = z.object({ share: real, low: real, high: real, of: z.number().int() });
export const proofRowSchema = z.object({
    detector: z.string(),
    condition: z.string(),
    source: z.enum(["made", "reference"]),
    isKeptBack: z.boolean(),
    quantity: z.enum(QUANTITY_IDS).nullable(),
    people: z.number().int(),
    hours: real,
    known: z.number().int(),
    told: z.number().int(),
    cannotSay: z.number().int(),
    missed: z.number().int(),
    wrong: z.number().int(),
    middleMiss: real.nullable(),
    farMiss: real.nullable(),
    inside: shareSchema.nullable(),
    found: shareSchema.nullable(),
}) satisfies z.ZodType<ProofRow>;

/** What a reading promises is 19 of 20; a condition under this is closed by the gate of its detector. */
export const LEAST_INSIDE = 0.9;

function shareOf(trials: readonly Trial[], isGood: (trial: Trial) => boolean): Share | null {
    if (trials.length === 0) {
        return null;
    }

    const measure = (some: readonly Trial[]) => some.filter(isGood).length / some.length;
    const share = measure(trials);
    return { share, of: trials.length, ...rangeOfShare(trials, { share, groupOf: ({ person }) => person, measure }) };
}

type RowKey = Pick<ProofRow, "detector" | "condition" | "source" | "isKeptBack">;

export const rowName = ({ detector, condition, source, isKeptBack }: RowKey): string =>
    `${detector} | ${source} | ${condition}${isKeptBack ? " | kept back" : ""}`;

export function rowsOf(shown: readonly Shown[]): ProofRow[] {
    return [...Map.groupBy(shown, rowName).values()].map((pieces) => {
        const [{ detector, condition, source, isKeptBack }] = pieces;
        const trials = pieces.flatMap(trialsOf);
        const there = trials.filter(({ known }) => known !== null);
        const count = (answer: Trial["told"]["answer"]) => there.filter(({ told }) => told.answer === answer).length;
        const misses = there.map(missOf).flatMap((miss) => (miss === null ? [] : [Math.abs(miss)]));
        return {
            detector,
            condition,
            source,
            isKeptBack,
            quantity: pieces.flatMap(({ readings }) => readings)[0]?.quantity ?? null,
            people: new Set(pieces.map(({ person }) => person)).size,
            hours: pieces.reduce((sum, { seconds }) => sum + seconds, 0) / 3600,
            known: there.length,
            told: count("value"),
            cannotSay: count("cannot say"),
            missed: count("missed"),
            wrong: trials.length - there.length,
            middleMiss: percentile(misses, 0.5) ?? null,
            farMiss: percentile(misses, 0.95) ?? null,
            inside: shareOf(
                there.filter((trial) => isInside(trial) !== null),
                (trial) => isInside(trial) === true
            ),
            found: shareOf(
                there.filter(({ told }) => told.answer !== "cannot say"),
                ({ told }) => told.answer === "value"
            ),
        };
    });
}

/** The mistakes to read one by one: first what is outside its own error by most, then what was missed or made up. */
export function worstOf(shown: readonly Shown[], count: number): Trial[] {
    const trials = shown.filter(({ isKeptBack }) => !isKeptBack).flatMap(trialsOf);
    const weight = (trial: Trial): number => {
        const miss = missOf(trial);

        if (miss !== null && trial.told.answer === "value" && trial.told.plus !== null && trial.told.plus > 0) {
            return isInside(trial) ? 0 : Math.abs(miss) / trial.told.plus;
        }

        return trial.told.answer === "missed" || trial.known === null ? 1 : 0;
    };
    return trials
        .map((trial) => ({ trial, weight: weight(trial) }))
        .filter((one) => one.weight > 0)
        .sort((a, b) => b.weight - a.weight)
        .slice(0, count)
        .map(({ trial }) => trial);
}

/** Why a row is worse than it was, in words; empty when the difference is within what so few people can show. */
export function worseThan(now: readonly ProofRow[], before: readonly ProofRow[]): string[] {
    const earlier = new Map(before.map((row) => [rowName(row), row]));
    return now.flatMap((row) => {
        const old = earlier.get(rowName(row));

        if (!old) {
            return [];
        }

        const percent = (share: number) => `${Math.round(100 * share)}%`;
        const fell = (["inside", "found"] as const).flatMap((kind) => {
            const [was, is] = [old[kind], row[kind]];
            const words = { inside: "the known value lies inside the stated error", found: "found" }[kind];
            return was && is && is.high < was.share && is.share < was.low
                ? [`${rowName(row)}: ${words} in ${percent(is.share)}, it was ${percent(was.share)}`]
                : [];
        });
        const perHour = (one: ProofRow) => (one.hours > 0 ? one.wrong / one.hours : 0);
        // Of a few wrong finds, twice the root of the count comes and goes by chance.
        const most = old.wrong + 2 * Math.sqrt(old.wrong + 1);
        return row.wrong > most && perHour(row) > perHour(old)
            ? [...fell, `${rowName(row)}: ${row.wrong} wrong finds, there were ${old.wrong}`]
            : fell;
    });
}
