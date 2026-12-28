import { z } from "zod";

/**
 * A question of Today, of the Posting page and of the panel "At work". An answer names the method of the thing that owns the
 * question. So there is no "today.answer" and no table from a key to a handler, and the window, a command and the REPL say yes the same way.
 */
export const askSchema = z.object({
    key: z.string(),
    text: z.string(),
    /** An address to look at before he answers. */
    look: z.string().optional(),
    /** What a yes costs: "2 min 23 s of sound", a price, or null. */
    costs: z.string().nullable(),
    answers: z.array(
        z.object({
            label: z.string(),
            method: z.string(),
            params: z.record(z.string(), z.unknown()),
            /** What is true after this answer, for a message that stands there a moment. */
            done: z.string().optional(),
            /** The call that takes the answer back. */
            undo: z.object({ method: z.string(), params: z.record(z.string(), z.unknown()) }).optional(),
        })
    ),
    about: z.object({ streamer: z.string().optional(), vodId: z.string().optional(), clipId: z.string().optional() }),
});
export type Ask = z.infer<typeof askSchema>;
