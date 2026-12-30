import { isRecord } from "@genesiscz/utils/object";
import { xPostUrl } from "../ref";
import type { XMedia, XPost, XQuotedPost, XVariant } from "../types";
import { containerOf, mainUrl } from "./media";
import { at, count, isoTime, list, text } from "./pick";

/**
 * X's own web answers come in two shapes: the classic one (`legacy.full_text`), which guests and signed-in pages get,
 * and the one of the signed-out page since 2026 (`details.full_text`, `counts`, `media_entities2`). Both are read here,
 * so a driver never has to know which client X served.
 */

/** Rows X adds under a conversation that are not part of it: "Discover more" and advertisements. */
const FOREIGN_ENTRY = /^(?:tweetdetailrelatedtweets|promoted|who-to-follow|community-to-join)/;

interface UrlEntity {
    short: string;
    full: string;
}

function urlsOf(value: unknown): UrlEntity[] {
    return list(value).flatMap((entry) => {
        const short = text(at(entry, "url"));
        const full = text(at(entry, "expanded_url"));
        return short && full ? [{ short, full }] : [];
    });
}

function mediaOf(value: unknown): XMedia | null {
    const kind = text(at(value, "type"));
    const picture = text(at(value, "media_url_https"));

    if (!kind || !picture) {
        return null;
    }

    const size = { width: count(at(value, "original_info.width")), height: count(at(value, "original_info.height")) };

    if (kind === "photo") {
        return {
            type: "photo",
            url: `${picture}?name=orig`,
            thumbnail: null,
            ...size,
            durationSec: null,
            variants: [],
        };
    }

    const variants = list(at(value, "video_info.variants")).flatMap((entry): XVariant[] => {
        const url = text(at(entry, "url"));
        const container = url ? containerOf(url, text(at(entry, "content_type"))) : null;
        return url && container ? [{ url, bitrate: count(at(entry, "bitrate")), container }] : [];
    });
    const ms = count(at(value, "video_info.duration_millis"));

    return {
        type: kind === "animated_gif" ? "gif" : "video",
        url: mainUrl(variants) ?? picture,
        thumbnail: picture,
        ...size,
        durationSec: ms ? ms / 1000 : null,
        variants,
    };
}

/** A tweet result without its wrappers, or null when the value is something else. */
function tweetOf(value: unknown): Record<string, unknown> | null {
    if (!isRecord(value)) {
        return null;
    }

    if (value.__typename === "TweetWithVisibilityResults") {
        return tweetOf(value.tweet);
    }

    const hasText = text(at(value, "legacy.created_at")) ?? count(at(value, "details.created_at_ms"));
    return text(value.rest_id) && hasText !== null && isRecord(value.core) ? value : null;
}

function quotedTweet(tweet: Record<string, unknown>): Record<string, unknown> | null {
    return tweetOf(at(tweet, "quoted_status_result.result")) ?? tweetOf(at(tweet, "quoted_tweet_results.result"));
}

function articleOf(tweet: Record<string, unknown>): XPost["article"] {
    const article = at(tweet, "article.article_results.result");
    const title = text(at(article, "title"));

    if (!title) {
        return null;
    }

    const blocks = list(at(article, "content_state.blocks")).flatMap((block) => text(at(block, "text")) ?? []);
    const plain = text(at(article, "plain_text"));
    return {
        title,
        text: plain ?? (blocks.length > 0 ? blocks.join("\n\n") : (text(at(article, "preview_text")) ?? "")),
    };
}

function bodyOf(tweet: Record<string, unknown>, media: unknown[]): string {
    const note = at(tweet, "note_tweet.note_tweet_results.result");
    const long = text(at(note, "text"));
    let body = long ?? text(at(tweet, "legacy.full_text")) ?? text(at(tweet, "details.full_text")) ?? "";

    for (const { short, full } of [
        ...urlsOf(at(note, "entity_set.urls")),
        ...urlsOf(at(tweet, "legacy.entities.urls")),
        ...urlsOf(tweet.url_entities),
    ]) {
        body = body.replaceAll(short, () => full);
    }

    for (const item of media) {
        const short = text(at(item, "url"));
        body = short ? body.replaceAll(short, "") : body;
    }

    // The signed-out answer names no short link for its media: it is always the last word of the text.
    if (media.length > 0) {
        body = body.replace(/\s*https:\/\/t\.co\/\w+\s*$/, "");
    }

    return body.trim();
}

function quotedPost(tweet: Record<string, unknown>): XQuotedPost | null {
    const id = text(tweet.rest_id);
    const user = at(tweet, "core.user_results.result");
    const handle = text(at(user, "core.screen_name")) ?? text(at(user, "legacy.screen_name"));

    if (!id || !handle) {
        return null;
    }

    const extended = list(at(tweet, "legacy.extended_entities.media"));
    const media = extended.length > 0 ? extended : list(tweet.media_entities2);
    const replyId = text(at(tweet, "legacy.in_reply_to_status_id_str")) ?? text(at(tweet, "reply_to_results.rest_id"));
    const replyHandle =
        text(at(tweet, "legacy.in_reply_to_screen_name")) ??
        text(at(tweet, "reply_to_user_results.result.core.screen_name"));

    return {
        id,
        url: xPostUrl(id, handle),
        author: {
            id: text(at(user, "rest_id")),
            handle,
            name: text(at(user, "core.name")) ?? text(at(user, "legacy.name")) ?? handle,
            followers: count(at(user, "relationship_counts.followers")) ?? count(at(user, "legacy.followers_count")),
        },
        text: bodyOf(tweet, media),
        createdAt: isoTime(at(tweet, "legacy.created_at") ?? at(tweet, "details.created_at_ms")),
        lang: text(at(tweet, "legacy.lang")),
        replyTo: replyId || replyHandle ? { id: replyId, handle: replyHandle } : null,
        conversationId: text(at(tweet, "legacy.conversation_id_str")),
        quoteId:
            text(at(tweet, "legacy.quoted_status_id_str")) ??
            text(at(tweet, "quoted_tweet_results.rest_id")) ??
            text(quotedTweet(tweet)?.rest_id),
        counts: {
            replies: count(at(tweet, "legacy.reply_count") ?? at(tweet, "counts.reply_count")),
            reposts: count(at(tweet, "legacy.retweet_count") ?? at(tweet, "counts.retweet_count")),
            likes: count(at(tweet, "legacy.favorite_count") ?? at(tweet, "counts.favorite_count")),
            quotes: count(at(tweet, "legacy.quote_count") ?? at(tweet, "counts.quote_count")),
            bookmarks: count(at(tweet, "legacy.bookmark_count") ?? at(tweet, "counts.bookmark_count")),
            views: count(at(tweet, "views.count")),
        },
        media: media.flatMap((entry) => mediaOf(entry) ?? []),
        card: null,
        poll: null,
        article: articleOf(tweet),
        communityNote: text(at(tweet, "birdwatch_pivot.subtitle.text")),
        sensitive: at(tweet, "legacy.possibly_sensitive") === true,
    };
}

function postOf(tweet: Record<string, unknown>): XPost | null {
    const post = quotedPost(tweet);
    const quoted = quotedTweet(tweet);
    return post ? { ...post, quote: quoted ? quotedPost(quoted) : null } : null;
}

/** Every post of an answer that belongs to the conversation, each once, in the order X sent them. */
export function graphqlPosts(answer: unknown): XPost[] {
    const found = new Map<string, XPost>();

    const walk = (value: unknown): void => {
        if (!isRecord(value)) {
            return;
        }

        const entry = text(value.entryId) ?? text(value.entry_id);

        if (entry && FOREIGN_ENTRY.test(entry)) {
            return;
        }

        const tweet = tweetOf(value);

        if (tweet) {
            // Its quoted post hangs on it, so nothing below a tweet is a post of the conversation.
            const post = postOf(tweet);

            if (post && !found.has(post.id)) {
                found.set(post.id, post);
            }

            return;
        }

        for (const child of Object.values(value)) {
            walk(child);
        }
    };

    walk(answer);
    return [...found.values()];
}

/** True when the answer offers more replies: a bottom or "show more" cursor. */
export function hasMoreReplies(answer: unknown): boolean {
    if (!isRecord(answer)) {
        return false;
    }

    const type = text(answer.cursorType) ?? text(answer.cursor_type);

    if (type && /^(?:Bottom|ShowMore)/.test(type) && text(answer.value)) {
        return true;
    }

    return Object.values(answer).some(hasMoreReplies);
}

/** Why X does not show the asked post, in its own word (`Protected`, `NsfwLoggedOut`, `Suspended`), or null. */
export function unavailableReason(answer: unknown): string | null {
    if (!isRecord(answer)) {
        return null;
    }

    if (answer.__typename === "TweetUnavailable") {
        return text(answer.reason) ?? "Unavailable";
    }

    for (const child of Object.values(answer)) {
        const reason = unavailableReason(child);

        if (reason) {
            return reason;
        }
    }

    return null;
}
