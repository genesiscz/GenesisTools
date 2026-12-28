import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { shape } from "../../shape";

/** A clip that is worked on in one of its shapes, by the tools of a clip and by the tools of the recording editor. */
export const shapeMethods = <S extends z.ZodRawShape>(detail: z.ZodObject<S>) =>
    [
        defineMethod({
            name: "clip.settle",
            params: z
                .object({
                    clipId: z.string().min(1),
                    format: shape,
                    /** What the menu calls the change that a tool of the recording editor has just made. */
                    name: z.string().min(1).max(200).optional(),
                })
                .strict(),
            result: detail.extend({ warnings: z.array(z.string()) }),
            doc: "After a tool of the recording editor changed the edit of a clip, or of one of its shapes: the change becomes a step with a name, which clip.undo takes back like every other one, and cuts that were made in a shape go into the clip. In a shape it also takes over what the clip has now. Without anything new it changes nothing.",
            effect: "reversible",
        }),
    ] as const;
