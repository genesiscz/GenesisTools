import { z } from "zod";

/** One downloadable form of a video: an mp4 file, or an HLS playlist. */
export const xVariantSchema = z.object({
    url: z.string(),
    bitrate: z.number().nullable(),
    container: z.enum(["mp4", "m3u8"]),
});
export type XVariant = z.infer<typeof xVariantSchema>;

export const xMediaSchema = z.object({
    type: z.enum(["photo", "video", "gif"]),
    /** The original photo, or the best mp4 of a video (its playlist when it has no mp4). */
    url: z.string(),
    thumbnail: z.string().nullable(),
    width: z.number().nullable(),
    height: z.number().nullable(),
    durationSec: z.number().nullable(),
    variants: z.array(xVariantSchema),
});
export type XMedia = z.infer<typeof xMediaSchema>;

export const xAuthorSchema = z.object({
    id: z.string().nullable(),
    handle: z.string(),
    name: z.string(),
    followers: z.number().nullable(),
});
export type XAuthor = z.infer<typeof xAuthorSchema>;

export const xCountsSchema = z.object({
    replies: z.number().nullable(),
    reposts: z.number().nullable(),
    likes: z.number().nullable(),
    quotes: z.number().nullable(),
    bookmarks: z.number().nullable(),
    views: z.number().nullable(),
});
export type XCounts = z.infer<typeof xCountsSchema>;

const postFields = {
    id: z.string(),
    url: z.string(),
    author: xAuthorSchema,
    text: z.string(),
    /** ISO time, or null when the source did not say. */
    createdAt: z.string().nullable(),
    lang: z.string().nullable(),
    /** The post this one answers; its id is null when the source names only the person. */
    replyTo: z.object({ id: z.string().nullable(), handle: z.string().nullable() }).nullable(),
    conversationId: z.string().nullable(),
    quoteId: z.string().nullable(),
    counts: xCountsSchema,
    media: z.array(xMediaSchema),
    card: z.object({ url: z.string(), title: z.string(), description: z.string().nullable() }).nullable(),
    poll: z
        .object({
            choices: z.array(z.object({ label: z.string(), votes: z.number().nullable() })),
            totalVotes: z.number().nullable(),
        })
        .nullable(),
    /** A long X article: its title and as much of its text as the source gave. */
    article: z.object({ title: z.string(), text: z.string() }).nullable(),
    communityNote: z.string().nullable(),
    sensitive: z.boolean(),
};

/** A post without its quoted post, which is how a quoted post itself is carried. */
export const xQuotedPostSchema = z.object(postFields);
export type XQuotedPost = z.infer<typeof xQuotedPostSchema>;

export const xPostSchema = z.object({ ...postFields, quote: xQuotedPostSchema.nullable() });
export type XPost = z.infer<typeof xPostSchema>;

export const xSkipSchema = z.object({
    driver: z.string(),
    reason: z.string(),
    /** The command that removes the reason, when there is one. */
    fix: z.string().nullable(),
});
export type XSkip = z.infer<typeof xSkipSchema>;

export const xConversationSchema = z.object({
    post: xPostSchema,
    /** What the post answers, the first post of the conversation first. */
    parents: z.array(xPostSchema),
    /** The author's own continuation after the post, in order. */
    thread: z.array(xPostSchema),
    replies: z.array(xPostSchema),
    coverage: z.object({
        /** false: the post answers something that no driver could read. */
        parents: z.boolean(),
        /** true: every reply X shows was read. false: there are more. */
        replies: z.boolean(),
        /** false: only the text was read, so the post may have media, a quote and counts that are not here. */
        media: z.boolean(),
        /** The reply count X itself reports. */
        repliesReported: z.number().nullable(),
    }),
    /** The drivers whose data is in this answer, in the order they answered. */
    drivers: z.array(z.string()),
    skipped: z.array(xSkipSchema),
    readAt: z.string(),
    cached: z.boolean(),
});
export type XConversation = z.infer<typeof xConversationSchema>;

export const NO_COUNTS: XCounts = {
    replies: null,
    reposts: null,
    likes: null,
    quotes: null,
    bookmarks: null,
    views: null,
};
