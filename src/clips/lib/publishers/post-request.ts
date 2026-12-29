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

/** Date turns 30 February into March and 24:00 into the next day; a post must not move like that. */
function isOnCalendar([year, month, day, hour, minute]: number[], isLocal: boolean): boolean {
    const date = new Date(Date.UTC(year, month - 1, day));
    const isDay = date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
    // The clock of this Mac skips an hour in spring.
    const isSkipped = isLocal && new Date(year, month - 1, day, hour, minute).getHours() !== hour;
    return isDay && hour < 24 && minute < 60 && !isSkipped;
}

/** "2026-12-29 18:00" is the time on this Mac; an ISO time with an offset stays what it says. */
export function parseTime(value: string): string {
    // Without an offset both forms mean the clock of this Mac.
    const isLocal = !/(?:z|[+-]\d{2}(?::?\d{2})?)$/iu.test(value);
    const time = new Date(value.replace(/^(\d{4}-\d{2}-\d{2}) /u, "$1T"));
    const written = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(value);

    if (!written || Number.isNaN(time.getTime()) || !isOnCalendar(written.slice(1).map(Number), isLocal)) {
        throw new Error(`"${value}" is no time: write it as "2026-12-29 18:00"`);
    }

    return time.toISOString();
}
