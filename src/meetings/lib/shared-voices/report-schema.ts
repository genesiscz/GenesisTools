import { z } from "zod";

/** A shorter start of an id could name another voice tomorrow. */
export const LEAST_ID_LENGTH = 6;

const unknownVoiceSchema = z.object({
    /** What `voices apart` takes. */
    id: z.string(),
    meeting: z.string(),
    title: z.string(),
    project: z.string().optional(),
    /** What its lines show: a number (`Person 2`), or a guess that asks. */
    shownAs: z.string(),
    seconds: z.number(),
    lines: z.number().int(),
    /** The start of its longest line, to play it. */
    atSec: z.number(),
    question: z.string().optional(),
    /** `asks`: its question is open. `waits`: another meeting asks. `none`: it was skipped, or nothing asks about it. */
    state: z.enum(["asks", "waits", "none"]),
});

export const unknownVoicesSchema = z.object({
    /** `each`: every meeting asks for itself, whatever the groups say. */
    setting: z.enum(["once", "each"]),
    people: z.array(
        z.object({
            seat: z.enum(["mic", "call"]),
            meetings: z.number().int(),
            seconds: z.number(),
            voices: z.array(unknownVoiceSchema),
        })
    ),
    /** Unknown voices that speak in one meeting only. */
    alone: z.number().int(),
});
export type UnknownVoices = z.infer<typeof unknownVoicesSchema>;
