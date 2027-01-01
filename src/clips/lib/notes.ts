import { z } from "zod";
import { changeJsonFile, readJsonFile } from "./json-file";

/**
 * What a person asked a model for, and the facts they checked themselves. `<movie>.notes.json`. A model never
 * writes a check: it has no source to give, and a stamp without a source is not drawn.
 */
export const notesSchema = z.object({
    version: z.literal(1),
    cards: z.array(z.object({ word: z.string(), gloss: z.string() })).default([]),
    voice: z.array(z.object({ atSec: z.number().nonnegative(), text: z.string() })).default([]),
    /** Sentences that somebody can check. They draw nothing. */
    claims: z.array(z.object({ atSec: z.number().nonnegative(), claim: z.string() })).default([]),
    checks: z
        .array(
            z.object({
                atSec: z.number().nonnegative(),
                claim: z.string(),
                verdict: z.enum(["true", "false"]),
                source: z.url({ protocol: /^https?$/ }),
            })
        )
        .default([]),
});
export type Notes = z.infer<typeof notesSchema>;

export const notesPathFor = (movie: string) => `${movie}.notes.json`;
export const readNotes = (movie: string): Notes =>
    readJsonFile(notesPathFor(movie), notesSchema) ?? notesSchema.parse({ version: 1 });

/** Changes some of the notes as one step; the other kinds stay as they are in the file. */
export const changeNotes = (movie: string, change: (now: Notes) => Partial<Notes>): Notes =>
    changeJsonFile(notesPathFor(movie), notesSchema, (saved) => {
        const now = saved ?? notesSchema.parse({ version: 1 });
        return { ...now, ...change(now) };
    });
