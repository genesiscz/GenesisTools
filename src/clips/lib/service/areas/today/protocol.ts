import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { CLIP_PLATFORMS } from "../../../channels";
import { clipCardSchema, unreadableSchema } from "../../../clip-card";
import { planRowSchema } from "../../../publishers/post-place";
import { askSchema } from "./ask";

const curve = z.array(z.number().min(0).max(1)).max(240).nullable();

/** One recording that is new for the person, with what the app made of it. */
export const todayStreamSchema = z.object({
    recordingId: z.string(),
    title: z.string(),
    streamer: z.string().nullable(),
    /** The name as he writes it. */
    name: z.string(),
    startedAt: z.string().nullable(),
    durationSec: z.number(),
    /** The hill, 0..1 from the start to the end; null when nothing was loaded. */
    chat: curve,
    sound: curve,
    /** The highest places of the chat. */
    peaks: z
        .array(
            z.object({
                atSec: z.number(),
                count: z.number().int().nonnegative(),
                emote: z.object({ name: z.string(), picture: z.string().nullable() }).nullable(),
            })
        )
        .max(6),
    /** Moments that have no clip yet. */
    moments: z.array(z.object({ id: z.string(), atSec: z.number(), say: z.string() })),
    /** Why there is less than he asked for, or what still happens: "8 clips take about 13 minutes". */
    note: z.string().nullable(),
    clips: z.array(clipCardSchema),
});

export const todaySchema = z.object({
    /** What counts as new began here. */
    since: z.string(),
    streams: z.array(todayStreamSchema),
    /** The posts of today, and each one that waits for the person. */
    posts: z.array(planRowSchema),
    asks: z.array(askSchema),
    /** Public clips whose views moved. */
    views: z.array(
        z.object({
            clipId: z.string(),
            platform: z.enum(CLIP_PLATFORMS),
            now: z.number().int().nonnegative(),
            more: z.number().int(),
            /** What a post of this streamer usually has at this age. */
            usual: z.number().nullable(),
        })
    ),
    live: z.array(z.object({ streamer: z.string(), site: z.string(), since: z.string().nullable() })),
    unreadable: z.array(unreadableSchema),
});
export type Today = z.infer<typeof todaySchema>;

export const todayMethods = [
    defineMethod({
        name: "today.get",
        params: z.object({}).strict(),
        result: todaySchema,
        doc: "What is new since the person last looked: streams with their clips, posts of today, questions, views and who is live. Reads saved data only.",
        effect: "read",
    }),
] as const;
