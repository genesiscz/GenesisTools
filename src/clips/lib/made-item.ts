import { z } from "zod";

export const ITEM_KINDS = ["text", "zoom", "layer", "shape", "redaction", "voiceover", "mute"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
/** No thing of its own but a value of the edit that was changed. Its `item` is the operation that sets it back. */
export const SETTING = "setting";

/** One thing that an accepted proposal put into the edit, as it was written (edit-takes.ts reads it). */
export const madeItemSchema = z.object({
    kind: z.enum([...ITEM_KINDS, SETTING]),
    id: z.string(),
    item: z.record(z.string(), z.unknown()),
});
export type MadeItem = z.infer<typeof madeItemSchema>;
