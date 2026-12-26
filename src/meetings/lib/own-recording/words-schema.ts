import { z } from "zod";

export const ownWordsParamsSchema = z
    .object({
        /** A meeting id, a unique prefix, `last`, or `wisprflow:<id>`. */
        meeting: z.string().min(1),
        /** Who writes the speech down. Absent: the local model. Any other provider can cost money. */
        provider: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        /** What is spoken: a code such as `cs`, or `auto`. */
        language: z
            .string()
            .regex(/^(?:[a-z]{2,3}|auto)$/)
            .optional(),
    })
    .strict();

export const ownWordsPlanSchema = z.object({
    meeting: z.string(),
    title: z.string(),
    provider: z.string(),
    model: z.string(),
    /** The sound goes to a server, and the run can cost money. */
    remote: z.boolean(),
    language: z.string(),
    /** Nobody set a language: the sound can show another one than `language`. */
    languageFromSound: z.boolean().optional(),
    /** Seconds of sound for the model: the speech, or all of the tracks while the speech is not measured. */
    seconds: z.number(),
    speechMeasured: z.boolean(),
    /** Null: the price of this model is not known. */
    usd: z.number().nullable(),
    /** `lines`: the words become the transcript. `comparison`: another source owns the lines, and nothing changes. */
    use: z.enum(["lines", "comparison"]),
    /** Our own earlier words that the new ones replace, with the open suggestions that go with them. */
    replaces: z
        .object({ model: z.string(), madeAt: z.string(), lines: z.number(), suggestions: z.number() })
        .optional(),
    /** Why nothing would run. */
    refusal: z.string().optional(),
});
export type OwnWordsPlan = z.infer<typeof ownWordsPlanSchema>;

export const ownWordsMadeSchema = z.object({
    meeting: z.string(),
    /** `nothing`: nobody speaks on the tracks, and the meeting stays as it was. */
    use: z.enum(["lines", "comparison", "nothing"]),
    lines: z.number(),
    model: z.string(),
    /** Seconds of speech that the model read in this run; the rest was saved from an earlier one. */
    readSec: z.number(),
    /** What a reader of the lines has to know, in sentences: sound that could not be read, and a language that the sound showed. */
    notes: z.array(z.string()).optional(),
});
export type OwnWordsMade = z.infer<typeof ownWordsMadeSchema>;
