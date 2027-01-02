import { z } from "zod";
import cards from "./science/cards.json";
import sources from "./science/sources.json";

/**
 * What research says about a thing that can be measured or that people believe in. A detector names its card, so no value
 * reaches a person without what it shows, what it does not show and where that was read.
 */
export type ScienceId = keyof typeof cards;
export type SourceId = keyof typeof sources;

const text = z.string().min(1);
const sourceSchema = z
    .object({
        authors: text,
        year: z.number().int(),
        title: text,
        url: z.url(),
        /** How much of it was read for the card. */
        read: z.enum(["full", "part", "abstract"]),
    })
    .strict();

const cardSchema = z
    .object({
        title: text,
        shows: text,
        showsNot: text,
        /** How well research supports that it says anything about a person's state or honesty; of a physical value, about the thing. */
        strength: z.enum(["none", "weak", "mixed", "good"]),
        /** The difference between lies and truths over many people. It is never a probability for one person. */
        lie: z
            .object({
                effect: z.enum(["d", "g", "r"]),
                value: z.number(),
                low: z.number().nullable(),
                high: z.number().nullable(),
                studies: z.number().int().nullable(),
                people: z.number().int().nullable(),
                direction: z.enum(["more in lies", "less in lies", "none"]),
                source: z.string(),
            })
            .strict()
            .nullable(),
        belief: z.object({ says: text, truth: text }).strict().nullable(),
        /** Other reasons of every day for the same change. */
        usualCauses: z.array(text),
        /** What must hold before two moments can be compared. */
        needs: z.array(text),
        cites: z.array(z.object({ source: z.string(), where: text, quote: text }).strict()).min(1),
    })
    .strict();

export type ScienceSource = z.infer<typeof sourceSchema>;
export type ScienceCard = z.infer<typeof cardSchema>;

export const SCIENCE_IDS = Object.keys(cards) as ScienceId[];

export const scienceOf = (id: ScienceId): ScienceCard => cardSchema.parse(cards[id]);

/** The sources of a card, each one once, with the sentences that the card rests on. */
export function sourcesOf({ cites }: ScienceCard) {
    const all: Readonly<Record<string, unknown>> = sources;
    return [...new Set(cites.map(({ source }) => source))].map((id) => ({
        ...sourceSchema.parse(all[id]),
        quotes: cites.filter(({ source }) => source === id).map(({ where, quote }) => ({ where, quote })),
    }));
}

const STRENGTH: Record<ScienceCard["strength"], string> = {
    none: "research found nothing that it says about a person",
    weak: "the evidence is weak",
    mixed: "studies disagree",
    good: "the evidence is good",
};

/** Where the usual words for the size of a difference start. */
const SIZES = { d: [0.2, 0.5, 0.8], g: [0.2, 0.5, 0.8], r: [0.1, 0.3, 0.5] } as const;
const SAID = ["a very small", "a small", "a medium", "a large"] as const;

export const sayStrength = (strength: ScienceCard["strength"]): string => STRENGTH[strength];

/** The evidence in one line. Of a difference between lies and truths it gives the size, the range and the number of studies. */
export function sayEvidence({ strength, lie }: ScienceCard): string {
    if (!lie) {
        return STRENGTH[strength];
    }

    const { effect, value, low, high, studies } = lie;
    const range = low === null || high === null ? "" : `, from ${low} to ${high}`;
    const numbers = `effect size ${effect} = ${value}${range}${studies === null ? "" : `, ${studies} studies`}`;

    if (low === null || high === null ? Math.abs(value) < 0.05 : low <= 0 && high >= 0) {
        return `lies and truths do not differ in it (${numbers})`;
    }

    const size = SAID[SIZES[effect].filter((least) => Math.abs(value) >= least).length];
    return `${size} difference between lies and truths over many people, which says nothing about one person (${numbers})`;
}
