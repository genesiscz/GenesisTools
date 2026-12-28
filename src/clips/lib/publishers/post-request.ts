import { z } from "zod";
import { CLIP_PLATFORMS } from "../channels";
import { DISCLOSURES } from "./types";

/** What a person asks to post. A plan keeps it, so that the later post is the same one. */
export const postRequestSchema = z.object({
    clipId: z.string().min(1),
    channelId: z.string().min(1),
    platform: z.enum(CLIP_PLATFORMS),
    /** Absent: the one the account is connected with, else by hand. */
    publisher: z.string().optional(),
    /** Absent: the caption made from the title, the credit and the programme's tags. */
    caption: z.string().optional(),
    /** For a site with a title of its own. Absent: the saved title, else the clip's name. */
    title: z.string().optional(),
    /** Absent: the words of the caption's hashtags. */
    tags: z.array(z.string()).optional(),
    disclosure: z.enum(DISCLOSURES).optional(),
    /** Set when AI made or changed what is seen or heard; `reason` says what. Absent: it did not. */
    madeByAi: z.object({ made: z.boolean(), reason: z.string().optional() }).optional(),
    coverSec: z.number().nonnegative().optional(),
    settings: z.record(z.string(), z.string()).optional(),
    /** Absent: now. Else the time of the post, with its offset. */
    at: z.string().datetime({ offset: true }).optional(),
});
export type PostRequest = z.infer<typeof postRequestSchema>;

/** "2026-12-29 18:00" is the time on this Mac; an ISO time with an offset stays what it says. */
export function parseTime(value: string): string {
    const time = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value) ? new Date(value.replace(" ", "T")) : new Date(value);

    if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(value) || Number.isNaN(time.getTime())) {
        throw new Error(`"${value}" is no time: write it as "2026-12-29 18:00"`);
    }

    return time.toISOString();
}
