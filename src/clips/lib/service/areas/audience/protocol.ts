import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { shape } from "../../shape";
import { shownAudienceSchema } from "./shape";

/**
 * The rude words of a clip. The level itself is a big switch: clip.look { audience } sets it for a clip and
 * look.defaults for a streamer or for all.
 */

const clipId = z.string().min(1);

export const audienceMethods = <S extends z.ZodRawShape>(detail: z.ZodObject<S>) => {
    const changed = detail.extend({ warnings: z.array(z.string()) });
    return [
        defineMethod({
            name: "audience.get",
            params: z.object({ clipId }).strict(),
            result: shownAudienceSchema,
            doc: "Who may watch the clip: its level, what each level would change, and every rude word with its seconds, whether it is hidden and who said so. Nothing changes.",
            effect: "read",
        }),
        defineMethod({
            name: "audience.turn",
            params: z
                .object({
                    clipId,
                    format: shape,
                    /** A second inside each word. Left out with `hidden` null: every word that he turned over. */
                    at: z.array(z.number().nonnegative()).max(500).optional(),
                    /** Null: the level decides about it again. */
                    hidden: z.boolean().nullable(),
                })
                .strict()
                .refine(({ at, hidden }) => hidden === null || (at?.length ?? 0) > 0, { error: "Name the words" }),
            result: changed,
            doc: "Hides single words or lets them be heard, also words that are not rude, as one step. It holds in every shape of the clip. What he turned over stays so when the level changes.",
            effect: "reversible",
        }),
    ] as const;
};
