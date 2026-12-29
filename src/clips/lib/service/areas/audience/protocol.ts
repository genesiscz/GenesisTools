import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { AUDIENCES } from "../../../audience/levels";
import { CLIP_PLATFORMS, clipChannelSchema } from "../../../channels";
import { paramValuesSchema } from "../../../params";
import { shape } from "../../shape";
import { mixSetSchema, shownAudienceSchema, videoAudienceSchema, waysSchema } from "./shape";

/**
 * The rude words of a clip. The level itself is a big switch: clip.look { audience } sets it for a clip and
 * look.defaults for a streamer or for all.
 */

const clipId = z.string().min(1);
const which = {
    /** Words and screams of the list, by their ids. */
    ids: z.array(z.string()).max(500).optional(),
    /** Any other word, by a second inside it. */
    at: z.array(z.number().nonnegative()).max(500).optional(),
};

export const audienceMethods = <S extends z.ZodRawShape, J extends z.ZodType>(detail: z.ZodObject<S>, job: J) => {
    const changed = detail.extend({ warnings: z.array(z.string()) });
    return [
        defineMethod({
            name: "audience.get",
            params: z.object({ clipId }).strict(),
            result: shownAudienceSchema,
            doc: "Who may watch the clip: its level, what each level would change, and every rude word with its seconds, whether it is hidden, how, and who said so. Nothing changes.",
            effect: "read",
        }),
        defineMethod({
            name: "audience.turn",
            params: z
                .object({ clipId, format: shape, ...which, hidden: z.boolean().nullable() })
                .strict()
                .refine(({ ids = [], at = [], hidden }) => hidden === null || ids.length + at.length > 0, {
                    error: "Name the words",
                }),
            result: changed,
            doc: "Hides single words or lets them be heard, also words that are not rude, as one step. It holds in every shape of the clip. What he turned over stays so when the level changes. hidden null gives words back to the level, and without words all that he turned over.",
            effect: "reversible",
        }),
        defineMethod({
            name: "audience.how",
            params: z
                .object({
                    clipId,
                    format: shape,
                    ...which,
                    /** A mix of audience.sets. */
                    set: z.string().optional(),
                    values: paramValuesSchema.optional(),
                })
                .strict()
                .refine(({ set, values }) => set !== undefined || values !== undefined, {
                    error: "Name a mix or values",
                }),
            result: changed,
            doc: "How words are hidden: sound, letters, picture, and the values of the effect bleep. For the named words, or without any for every word of the clip, also the ones that are hidden later. A null takes one value back. `file` takes the path of a sound; it is copied.",
            effect: "reversible",
        }),
        defineMethod({
            name: "audience.sets",
            params: z.object({ clipId: clipId.optional() }).strict(),
            result: z.object({ sets: z.array(mixSetSchema), ways: waysSchema }),
            doc: "The ready mixes, then his own ones, and every way that a mix can be made of.",
            effect: "read",
        }),
        defineMethod({
            name: "audience.preview",
            params: z
                .object({
                    clipId,
                    set: z.string().optional(),
                    values: paramValuesSchema.optional(),
                    word: z.string().optional(),
                })
                .strict(),
            result: z.object({
                /** Null while the job draws it. */
                movie: z.string().nullable(),
                poster: z.string().nullable(),
                durationSec: z.number(),
                /** 0..1 of the height of the picture: the middle of what a small tile has to show, the letters and the mouth. */
                middle: z.number(),
                job: job.nullable(),
            }),
            doc: "Two moving seconds of this clip with a word hidden by a mix, with its sound. The clip does not change. The same picture is drawn once.",
            effect: "reversible",
        }),
        defineMethod({
            name: "audience.video",
            params: z.object({ id: z.string().min(1) }).strict(),
            result: videoAudienceSchema,
            doc: 'The dial of a full video: its level, and what each level would hide over all of its clips. compilation.set { op: "audience" } sets it. What somebody turned over in a clip stays.',
            effect: "read",
        }),
        defineMethod({
            name: "audience.account",
            params: z
                .object({
                    channelId: z.string(),
                    platform: z.enum(CLIP_PLATFORMS),
                    level: z.enum(AUDIENCES).nullable(),
                })
                .strict(),
            result: z.object({ channel: clipChannelSchema }),
            doc: "Who watches an account. A clip on a more open level goes there in a version of its own, and the clip does not change. Null: every clip goes there as it is.",
            effect: "reversible",
        }),
        defineMethod({
            name: "audience.save",
            params: z.object({ title: z.string().trim().min(1).max(60), values: paramValuesSchema }).strict(),
            result: z.object({ set: mixSetSchema }),
            doc: "Keeps a mix in the library of styles. The same title again changes it.",
            effect: "reversible",
        }),
        defineMethod({
            name: "audience.forget",
            params: z.object({ set: z.string() }).strict(),
            result: z.object({ removed: z.boolean() }),
            doc: "Takes an own mix out of the library. Words that are hidden with it stay as they are.",
            effect: "reversible",
        }),
        defineMethod({
            name: "audience.learn",
            params: z
                .object({
                    clipId,
                    format: shape,
                    text: z.string().trim().min(1).max(60),
                    /** True: always hide it. False: it is no rude word. Null: only never ask again, or take back what was said. */
                    rude: z.boolean().nullable(),
                    scope: z.enum(["streamer", "all"]),
                })
                .strict(),
            result: changed,
            doc: "Remembers what a word is, for this streamer or for all, from now on. This clip follows at once; what he turned over himself stays. Clips that are made already say that they would change.",
            effect: "reversible",
        }),
    ] as const;
};
