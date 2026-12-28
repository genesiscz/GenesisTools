import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { z } from "zod";
import { effectParamSchema, paramValuesSchema } from "../params";
import { shape } from "./shape";

/** The captions of a clip: the styles to choose from, how one looks on this clip, and the choice. */

const id = z.string().min(1);
const FOLLOW = z.enum(["still", "seam", "face", "speaker", "behind", "free"]);

export const captionStyleSchema = z.object({
    id: z.string(),
    title: z.string(),
    /** One of `groups`. */
    group: z.string(),
    about: z.string(),
    /** A person saved it. */
    own: z.boolean(),
    /** A png with clear ground, 480x240; null until the job `captions.pictures` drew it. */
    picture: z.string().nullable(),
    /** What each control of `params` is in this style. */
    values: paramValuesSchema,
});
export type CaptionStyleRow = z.infer<typeof captionStyleSchema>;

export const captionsAnswerSchema = z.object({
    groups: z.array(z.object({ id: z.string(), title: z.string() })),
    styles: z.array(captionStyleSchema),
    /** The controls that change a style, the main ones first. */
    params: z.array(effectParamSchema),
    /** `blocked`: why this clip cannot have it. */
    follows: z.array(z.object({ id: FOLLOW, title: z.string(), about: z.string(), blocked: z.string().nullable() })),
    /** Null without a clip, and for a clip without captions. */
    chosen: z
        .object({
            styleId: z.string(),
            follow: FOLLOW,
            /** The controls that somebody changed. */
            changes: paramValuesSchema,
            from: z.enum(["clip", "creator", "all", "default"]),
            /** The whole look with every default, and the style that it is a copy of. Null where every line has one of its own. */
            look: textLookSchema.nullable().default(null),
        })
        .nullable(),
    /** What an example says in the previews, because nobody says a word in this clip. Null: he speaks himself, or no clip. */
    example: z.string().nullable().default(null),
    /** Two or three words that he says in this clip, or of the example: what a style is shown with. Null without a clip. */
    phrase: z.string().nullable().default(null),
});
export type CaptionsAnswer = z.infer<typeof captionsAnswerSchema>;

const choice = {
    follow: FOLLOW.optional(),
    /** Controls of the style, and `size`, `words`, `place` and `lines` of the captions. Null takes one back. */
    changes: paramValuesSchema.optional(),
};
/** All of the captions in this look, in place of the single controls of the style. */
const wholeLook = { look: textLookSchema.optional() };

export const captionMethods = <S extends z.ZodRawShape, J extends z.ZodType>(detail: z.ZodObject<S>, job: J) =>
    [
        defineMethod({
            name: "captions.styles",
            params: z.object({ clipId: id.optional(), format: shape }).strict(),
            result: captionsAnswerSchema,
            doc: "The caption styles in groups, the controls that change one, and where captions can stand. With a clip also what it has now. Missing pictures are drawn by a job captions.pictures; ask again after changed effects.",
            effect: "read",
        }),
        defineMethod({
            name: "captions.preview",
            params: z.object({ clipId: id, styleId: id, ...choice }).strict(),
            result: z.object({
                movie: z.string().nullable(),
                poster: z.string().nullable(),
                durationSec: z.number(),
                job: job.nullable(),
            }),
            doc: "Two seconds of this clip with this style, 360x640. A kept one comes at once. Else a job makes it, and the same call answers with the path when it is done. The clip never changes.",
            effect: "read",
        }),
        defineMethod({
            name: "captions.set",
            params: z
                .object({
                    clipId: id,
                    format: shape,
                    styleId: id.optional(),
                    ...choice,
                    ...wholeLook,
                    remember: z.enum(["clip", "creator", "all"]).optional(),
                    replace: z.literal(true).optional(),
                    /** Takes the captions out; their style and values rest. */
                    off: z.literal(true).optional(),
                })
                .strict(),
            result: detail.extend({
                warnings: z.array(z.string()),
                /** The scan that has to come first. The change goes in after it. */
                job: job.optional(),
            }),
            doc: "Gives the clip these captions, as one change that one undo takes back; captions that were off come on, and a call without a choice brings them back as they were. off: takes them out. Another style forgets the changes of the one before. look: a whole look in place of the single controls. remember: creator also for each new clip of this streamer, all for each new clip. Captions that were changed in the editor are refused (changedInEditor) without replace.",
            effect: "reversible",
        }),
        defineMethod({
            name: "captions.save",
            params: z
                .object({ title: z.string().trim().min(1).max(60), styleId: id, changes: paramValuesSchema })
                .strict(),
            result: z.object({ style: captionStyleSchema }),
            doc: "Saves a changed style as an own one, for every clip. The same title replaces the one before.",
            effect: "reversible",
        }),
        defineMethod({
            name: "captions.forget",
            params: z.object({ styleId: id }).strict(),
            result: z.object({ removed: z.boolean() }),
            doc: "Takes an own style out of the list. A clip that has it keeps it.",
            effect: "reversible",
        }),
    ] as const;
