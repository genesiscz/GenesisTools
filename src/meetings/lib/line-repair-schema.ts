import { lineShiftSchema } from "@genesiscz/utils/meetings/record";
import { z } from "zod";

/** What happened to items (`MovedItems` in line-moves.ts). */
const movedItemsSchema = z.object({
    moved: z.number(),
    split: z.number(),
    dropped: z.number(),
    unplaced: z.number(),
});

export const lineRepairSchema = z.object({
    /** Meetings whose source could answer. */
    checked: z.number(),
    /** Those whose source lost sound of one side and wrote the lines of that side too early. */
    meetings: z.array(
        z.object({
            meeting: z.string(),
            shifts: z.array(lineShiftSchema),
            /** Whether the lines and the items of the record move; false when they stand at the right time already. */
            lines: z.boolean(),
            /** Lines that the source's draft had repeated at the end, and that go. */
            repeated: z.number(),
            items: movedItemsSchema,
            journal: movedItemsSchema,
            /** Whether the record's copy of the source's sound gets the lost side at the right time. */
            sound: z.boolean(),
            /** Voice samples of this side from the old times. They keep teaching, and their clip plays another moment. */
            samples: z.number(),
            backup: z.string().optional(),
        })
    ),
    skipped: z.array(z.object({ meeting: z.string(), reason: z.string() })),
    applied: z.boolean(),
});
export type LineRepair = z.infer<typeof lineRepairSchema>;
