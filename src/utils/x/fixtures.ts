/** Invented answers of the sources X is read through, for tests. Shapes copied from real answers of 2026-12-29. */

export interface FakePost {
    id: string;
    handle: string;
    text?: string;
    replyTo?: { id: string; handle: string };
    quote?: FakePost;
    video?: boolean;
    photo?: boolean;
    replies?: number;
}

const CREATED = "Sat Dec 26 18:28:12 +0000 2026";
const VIDEO = "https://video.twimg.com/amplify_video/900/vid/avc1";
const FILES = [
    { url: `${VIDEO}/480x270/small.mp4`, bitrate: 256_000 },
    { url: `${VIDEO}/1280x720/mid.mp4`, bitrate: 2_176_000 },
    { url: `${VIDEO}/1920x1080/large.mp4`, bitrate: 10_368_000 },
];
const PLAYLIST = "https://video.twimg.com/amplify_video/900/pl/list.m3u8";

export const LARGE_FILE = FILES[2].url;

export function fxStatus({
    id,
    handle,
    text = `post ${id}`,
    replyTo,
    quote,
    video,
    photo,
    replies = 0,
}: FakePost): object {
    const media = [
        ...(video
            ? [
                  {
                      type: "video",
                      url: LARGE_FILE,
                      thumbnail_url: "https://pbs.twimg.com/thumb.jpg",
                      duration: 21.6,
                      width: 1920,
                      height: 1080,
                      formats: [{ url: PLAYLIST }, ...FILES.map((file) => ({ ...file, container: "mp4" }))],
                  },
              ]
            : []),
        ...(photo
            ? [{ type: "photo", url: "https://pbs.twimg.com/media/A.jpg?name=orig", width: 10, height: 20 }]
            : []),
    ];

    return {
        type: "status",
        id,
        text,
        author: { id: `1${id}`, screen_name: handle, name: handle.toUpperCase(), followers: 7 },
        replies,
        reposts: 1,
        likes: 2,
        quotes: 0,
        bookmarks: 0,
        views: 100,
        created_at: CREATED,
        lang: "en",
        replying_to: replyTo ? { screen_name: replyTo.handle, status: replyTo.id } : null,
        ...(quote ? { quote: fxStatus(quote) } : {}),
        ...(media.length > 0 ? { media: { all: media } } : {}),
    };
}

export function fxConversation(
    status: FakePost,
    { thread = [], replies = [], cursor }: { thread?: FakePost[]; replies?: FakePost[]; cursor?: string } = {}
): object {
    return {
        code: 200,
        status: fxStatus(status),
        thread: thread.map(fxStatus),
        replies: replies.map(fxStatus),
        cursor: cursor ? { bottom: cursor } : null,
    };
}

/** The answer X gives a guest and a signed-in page. */
export function classicTweet({
    id,
    handle,
    text = `post ${id}`,
    replyTo,
    quote,
    video,
    replies = 0,
}: FakePost): object {
    return {
        __typename: "Tweet",
        rest_id: id,
        core: {
            user_results: {
                result: {
                    rest_id: `1${id}`,
                    core: { screen_name: handle, name: handle.toUpperCase() },
                    relationship_counts: { followers: 7 },
                },
            },
        },
        views: { count: "100" },
        legacy: {
            full_text: video ? `${text} https://t.co/vid` : text,
            created_at: CREATED,
            lang: "en",
            reply_count: replies,
            retweet_count: 1,
            favorite_count: 2,
            quote_count: 0,
            bookmark_count: 0,
            conversation_id_str: "1",
            ...(replyTo ? { in_reply_to_status_id_str: replyTo.id, in_reply_to_screen_name: replyTo.handle } : {}),
            ...(video ? { extended_entities: { media: [{ url: "https://t.co/vid", ...videoEntity() }] } } : {}),
        },
        ...(quote ? { quoted_status_result: { result: classicTweet(quote) } } : {}),
    };
}

/** The answer X gives its own signed-out page since 2026. */
export function signedOutTweet({
    id,
    handle,
    text = `post ${id}`,
    replyTo,
    quote,
    video,
    replies = 0,
}: FakePost): object {
    return {
        __typename: "Tweet",
        rest_id: id,
        core: {
            user_results: {
                result: {
                    rest_id: `1${id}`,
                    core: { screen_name: handle, name: handle.toUpperCase() },
                    relationship_counts: { followers: 7 },
                },
            },
        },
        views: { count: "100" },
        counts: { reply_count: replies, retweet_count: 1, favorite_count: 2, quote_count: 0, bookmark_count: 0 },
        details: { full_text: video ? `${text} https://t.co/vid` : text, created_at_ms: Date.parse(CREATED) },
        legacy: { lang: "en" },
        ...(video ? { media_entities2: [videoEntity()] } : {}),
        ...(replyTo
            ? {
                  reply_to_results: { rest_id: replyTo.id },
                  reply_to_user_results: { result: { core: { screen_name: replyTo.handle } } },
              }
            : {}),
        ...(quote ? { quoted_tweet_results: { rest_id: quote.id, result: signedOutTweet(quote) } } : {}),
    };
}

function videoEntity(): object {
    return {
        type: "video",
        media_url_https: "https://pbs.twimg.com/thumb.jpg",
        original_info: { width: 1920, height: 1080 },
        video_info: {
            duration_millis: 21_600,
            variants: [
                { content_type: "application/x-mpegURL", url: PLAYLIST },
                ...FILES.map((file) => ({ ...file, content_type: "video/mp4" })),
            ],
        },
    };
}

/** A `TweetDetail` answer: the post with its neighbours, one unrelated post, and a cursor when there is more. */
export function detailAnswer(tweets: object[], { more = false }: { more?: boolean } = {}): object {
    return {
        data: {
            threaded_conversation_with_injections_v2: {
                instructions: [
                    {
                        type: "TimelineAddEntries",
                        entries: [
                            ...tweets.map((result, index) => ({
                                entryId: `conversationthread-${index}`,
                                content: { itemContent: { tweet_results: { result } } },
                            })),
                            {
                                entryId: "tweetdetailrelatedtweets-1",
                                content: {
                                    itemContent: {
                                        tweet_results: { result: classicTweet({ id: "666", handle: "advert" }) },
                                    },
                                },
                            },
                            ...(more
                                ? [{ entryId: "cursor-bottom-1", content: { cursorType: "Bottom", value: "next" } }]
                                : []),
                        ],
                    },
                ],
            },
        },
    };
}

export function vxStatus({ id, handle, text = `post ${id}`, replyTo, quote, video, replies = 0 }: FakePost): object {
    return {
        tweetID: id,
        user_screen_name: handle,
        user_name: handle.toUpperCase(),
        text,
        date_epoch: Date.parse(CREATED) / 1000,
        lang: "en",
        replies,
        retweets: 1,
        likes: 2,
        conversationID: "1",
        replyingTo: replyTo?.handle ?? null,
        replyingToID: replyTo?.id ?? null,
        qrt: quote ? vxStatus(quote) : null,
        media_extended: video
            ? [{ type: "video", url: LARGE_FILE, duration_millis: 21_600, size: { width: 1920, height: 1080 } }]
            : [],
    };
}
