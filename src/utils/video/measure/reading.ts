import { z } from "zod";
import { CHANNELS, type ChannelName, type Span, type Subject } from "./channel";
import { QUANTITY_IDS, type QuantityId } from "./quantity";

/** One cause of an error and how much of the whole error comes from it, 0..1. */
export interface ErrorPart {
    from: string;
    share: number;
}

/**
 * The true value lies inside plus and minus about 19 times of 20. So a cause gives two of its standard errors, or the
 * whole half step of something that is read in steps.
 */
export type ErrorBar =
    | {
          plus: number;
          minus: number /** The largest first: "scale", "fit", "frame". */;
          parts: readonly [ErrorPart, ...ErrorPart[]];
      }
    | { unknown: string };

/** No path builds a value without an error bar or a sentence that says why there is none. */
export type Outcome =
    | { state: "measured"; value: number; error: ErrorBar }
    | { state: "inconclusive"; because: string /** What would settle it: "30 s of speech". */; needs?: string };

/** The sentence is made from the same numbers that the code uses, so it never says another one than the one that ran. */
export interface Rule {
    say: string;
    params: Readonly<Record<string, number>>;
}

export type Quality = "good" | "fair" | "poor";

/** What a value was read from. It says how well something was measured, and never what it means. */
export interface Basis {
    channels: readonly ChannelName[];
    /** Values or frames that were read, and the share of the span in which something was read. */
    count: number;
    seen: number;
    /** Distinct frames a second; null for sound. */
    fps: number | null;
    quality: Quality;
    because: readonly string[];
}

/** The distance from what is usual for the same subject. */
export interface Against {
    baseline: string;
    difference: number;
    /** Null where a percentage means nothing: 20% more dBFS or degrees. */
    percent: number | null;
    /** In robust steps of the usual spread. */
    robustZ: number;
    /** How many windows were compared: of many some are unusual by chance. */
    windows: number;
}

/** One measured thing: a pitch curve, a pause or a value of g. */
export interface Reading {
    /** "pitch-peak/speaker:A/28.65": stable over runs, so a note and a choice stay with it. */
    id: string;
    detector: { id: string; version: number };
    quantity: QuantityId;
    of: Subject;
    when: Span & { peakSec: number };
    /** curve: the outcome is its middle and the values stand in the channel. result: made from other readings. */
    shape: { kind: "curve"; channel: ChannelName } | { kind: "event" } | { kind: "result"; from: readonly string[] };
    outcome: Outcome;
    against: Against | null;
    rule: Rule;
    basis: Basis;
    /** "the film plays at its real speed": the value falls with it, and nobody can put a number on it. */
    assumes: readonly string[];
    quote?: string;
    say: string;
}

/** What a detector writes; the runner adds who wrote it and by which rule. */
export type Draft = Omit<Reading, "id" | "detector" | "rule">;

/** An error from causes that do not depend on each other: they add as squares, and the largest is named first. */
export function errorOf(causes: readonly [Cause, ...Cause[]]): ErrorBar {
    const squaresOf = (some: readonly Cause[]) => some.reduce((sum, { size }) => sum + size * size, 0);
    const to = (side: NonNullable<Cause["only"]>) =>
        Math.sqrt(squaresOf(causes.filter(({ only = side }) => only === side)));
    const squares = squaresOf(causes);
    const [first, ...rest] = [...causes]
        .sort((a, b) => b.size - a.size)
        .map(({ from, size }) => ({ from, share: squares > 0 ? (size * size) / squares : 0 }));
    return { plus: to("plus"), minus: to("minus"), parts: [first, ...rest] };
}

export interface Cause {
    from: string;
    /** In the unit of the value, as wide as an error bar: about 19 times of 20. */
    size: number;
    /** The value can only be too small ("plus") or only too large ("minus") for this cause. */
    only?: "plus" | "minus";
}

const SUBJECT = /^(picture|sound|speaker:.+|face:\d+|thing:.+)$/;
export const subjectSchema = z.custom<Subject>((value) => typeof value === "string" && SUBJECT.test(value), {
    message: "not a subject: picture, sound, speaker:<id>, face:<number> or thing:<name>",
});

const real = z.number().finite();
const share = real.min(0).max(1);
const channelNameSchema = z.enum(Object.keys(CHANNELS) as [ChannelName, ...ChannelName[]]);
const errorPartSchema = z.object({ from: z.string().min(1), share });
const errorBarSchema = z.union([
    z
        .object({
            plus: real.positive(),
            minus: real.positive(),
            parts: z.tuple([errorPartSchema]).rest(errorPartSchema),
        })
        .strict(),
    z.object({ unknown: z.string().min(1) }).strict(),
]);
export const outcomeSchema = z.discriminatedUnion("state", [
    z.object({ state: z.literal("measured"), value: real, error: errorBarSchema }).strict(),
    z.object({ state: z.literal("inconclusive"), because: z.string().min(1), needs: z.string().optional() }).strict(),
]);

export const readingSchema = z.object({
    id: z.string().min(1),
    detector: z.object({ id: z.string(), version: z.number().int().positive() }),
    quantity: z.enum(QUANTITY_IDS),
    of: subjectSchema,
    when: z.object({ fromSec: real, toSec: real, peakSec: real }),
    shape: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("curve"), channel: channelNameSchema }),
        z.object({ kind: z.literal("event") }),
        z.object({ kind: z.literal("result"), from: z.array(z.string()).min(1) }),
    ]),
    outcome: outcomeSchema,
    against: z
        .object({
            baseline: z.string(),
            difference: real,
            percent: real.nullable(),
            robustZ: real,
            windows: z.number().int().nonnegative(),
        })
        .nullable(),
    rule: z.object({ say: z.string().min(1), params: z.record(z.string(), real) }),
    basis: z.object({
        channels: z.array(channelNameSchema),
        count: z.number().int().nonnegative(),
        seen: share,
        fps: real.nonnegative().nullable(),
        quality: z.enum(["good", "fair", "poor"]),
        because: z.array(z.string()),
    }),
    assumes: z.array(z.string()),
    quote: z.string().optional(),
    say: z.string().min(1),
}) satisfies z.ZodType<Reading>;
