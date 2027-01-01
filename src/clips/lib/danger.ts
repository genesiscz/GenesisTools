import { z } from "zod";

/** Where a dangerous word was found. */
export const DANGER_PLACES = ["speech", "song", "screen"] as const;

/**
 * What can get a channel punished. "red" has a word that was found. "unknown" is a song with a voice whose words nobody
 * checked. Null means that nothing was found, which is not the same as clean, so a page then says nothing at all.
 */
export const dangerSchema = z.object({
    level: z.enum(["red", "unknown"]),
    say: z.string(),
    marks: z.array(
        z.object({
            atSec: z.number(),
            /** The word as a page may show it. */
            masked: z.string(),
            where: z.enum(DANGER_PLACES),
        })
    ),
});
export type Danger = z.infer<typeof dangerSchema>;
