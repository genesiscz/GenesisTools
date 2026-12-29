import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { THUMBNAIL_LOOK_IDS } from "../../../compilation/thumbnail-looks/ids";
import { thumbnailSchema } from "../../../compilation/types";

/**
 * The post of a video made of clips: its title, its text, and the picture that stands for it. What a person chooses is
 * saved with `compilation.set` ({op: "post"} and {op: "thumbnail"}); nothing here posts anything.
 */

const id = z.string().min(1);

const drawnSchema = z.object({
    /** A JPEG of 1280x720. */
    path: z.string(),
    choice: thumbnailSchema,
});

export const videoPostSchema = z.object({
    id,
    title: z.string(),
    /** Titles to choose from, the one of the video first when it has its own. */
    titles: z.array(z.string()),
    text: z.string(),
    /** What the post says without what a person wrote. */
    made: z.object({ title: z.string(), text: z.string() }),
    /** True: a person wrote the title or the text. */
    saved: z.boolean(),
    /** The chapter lines that stand in the made text; empty until the video is drawn. */
    chapters: z.string(),
    /** One line for each streamer. */
    credits: z.array(z.string()),
    /** Where the words come from, for the page. */
    source: z.string(),
    thumbnail: z.object({
        /** The saved one, or null. */
        chosen: drawnSchema.nullable(),
        proposals: z.array(drawnSchema),
        looks: z.array(z.object({ id: z.enum(THUMBNAIL_LOOK_IDS), title: z.string(), color: z.string() })),
        colors: z.array(z.string()),
        /** The clips of the video that can give the picture and the heads. */
        entries: z.array(
            z.object({
                entry: id,
                clipId: id,
                title: z.string(),
                durationSec: z.number(),
                hasHead: z.boolean(),
            })
        ),
        /** Why a picture could not be drawn, or null. */
        why: z.string().nullable(),
    }),
});
export type VideoPostAnswer = z.infer<typeof videoPostSchema>;

export const videoPostMethods = [
    defineMethod({
        name: "compilation.post",
        params: z.object({ id }).strict(),
        result: videoPostSchema,
        doc: "The title, the text with its chapters and credit lines, and three proposals of the picture of a video. No model is asked. Nothing is posted.",
        effect: "read",
    }),
    defineMethod({
        name: "compilation.thumbnail",
        params: z.object({ id, choice: thumbnailSchema }).strict(),
        result: drawnSchema,
        doc: "Draws the picture with these words, look, colour, moment and heads, and answers the file. It saves nothing.",
        effect: "read",
    }),
] as const;
