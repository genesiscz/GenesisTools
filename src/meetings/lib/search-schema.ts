import { z } from "zod";

/** The hits a search returns when the caller names no limit; `total` counts them all. */
export const SEARCH_LIMIT = 50;

export const meetingSearchParamsSchema = z.strictObject({
    /** Every word (or quoted phrase) must be in one line. Case and accents do not count. */
    words: z.array(z.string()).min(1),
    /** any: a line with one of the words is a hit, and the lines with the most of them come first. Default all. */
    match: z.enum(["all", "any"]).optional(),
    project: z.string().min(1).optional(),
    /** Only lines this person says: a name or a part of it, against the name the transcript shows. */
    person: z.string().min(1).optional(),
    /** Meetings that start from here: YYYY-MM-DD or an ISO time. */
    since: z.string().min(1).optional(),
    /** Meetings that start up to here; a bare date takes that whole day. */
    until: z.string().min(1).optional(),
    limit: z.number().int().positive().optional(),
    /** Also search duplicates of a meeting whose original is searched too. */
    copies: z.boolean().optional(),
});

export type MeetingSearchParams = z.infer<typeof meetingSearchParamsSchema>;

export const meetingSearchResultSchema = z.object({
    /** Newest meeting first, then the order of the transcript. */
    hits: z.array(
        z.object({
            meeting: z.string(),
            title: z.string(),
            start: z.string(),
            project: z.string().optional(),
            speaker: z.string(),
            text: z.string(),
            /** Absent, like the three below, for a line that its source gave no time. */
            fromSec: z.number().optional(),
            toSec: z.number().optional(),
            /** The line's time on the meeting clock. */
            at: z.string().optional(),
            /** The command that plays the line. */
            play: z.string().optional(),
        })
    ),
    /** Matching lines, the ones past the limit too. */
    total: z.number(),
    /** Meetings whose transcript was searched. */
    searched: z.number(),
    withoutTranscript: z.number(),
    skippedCopies: z.number(),
    unreadable: z.array(z.object({ meeting: z.string(), reason: z.string() })),
});

export type MeetingSearchResult = z.infer<typeof meetingSearchResultSchema>;
