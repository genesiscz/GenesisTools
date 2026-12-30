import { isRecord } from "@genesiscz/utils/object";
import { xPostUrl } from "../ref";
import type { XMedia, XPost, XQuotedPost, XVariant } from "../types";
import { containerOf, mainUrl } from "./media";
import { at, count, isoTime, list, text } from "./pick";

function mediaOf(value: unknown): XMedia | null {
    const type = text(at(value, "type"));
    const url = text(at(value, "url"));

    if (!url || (type !== "photo" && type !== "video" && type !== "gif")) {
        return null;
    }

    const variants = list(at(value, "formats") ?? at(value, "variants")).flatMap((entry): XVariant[] => {
        const link = text(at(entry, "url"));
        const container = link ? containerOf(link, text(at(entry, "content_type"))) : null;
        return link && container ? [{ url: link, bitrate: count(at(entry, "bitrate")), container }] : [];
    });

    if (type !== "photo" && variants.length === 0) {
        variants.push({ url, bitrate: null, container: containerOf(url) ?? "mp4" });
    }

    return {
        type,
        url: type === "photo" ? url : (mainUrl(variants) ?? url),
        thumbnail: text(at(value, "thumbnail_url")),
        width: count(at(value, "width")),
        height: count(at(value, "height")),
        durationSec: count(at(value, "duration")),
        variants,
    };
}

function articleOf(value: unknown): XPost["article"] {
    const title = text(at(value, "title"));

    if (!title) {
        return null;
    }

    const blocks = list(at(value, "content.blocks")).flatMap((block) => text(at(block, "text")) ?? []);
    return { title, text: blocks.length > 0 ? blocks.join("\n\n") : (text(at(value, "preview_text")) ?? "") };
}

function pollOf(value: unknown): XPost["poll"] {
    const choices = list(at(value, "choices")).flatMap((choice) => {
        const label = text(at(choice, "label"));
        return label ? [{ label, votes: count(at(choice, "count")) }] : [];
    });
    return choices.length > 0 ? { choices, totalVotes: count(at(value, "total_votes")) } : null;
}

function quotedPost(value: unknown): XQuotedPost | null {
    const id = text(at(value, "id"));
    const handle = text(at(value, "author.screen_name"));

    // A tombstone (a deleted, private or suspended post) has an id but no author and no text.
    if (!isRecord(value) || !id || !handle || value.type === "tombstone") {
        return null;
    }

    const card = text(at(value, "card.url"));
    const replyId = text(at(value, "replying_to.status"));
    const replyHandle = text(at(value, "replying_to.screen_name"));

    return {
        id,
        url: xPostUrl(id, handle),
        author: {
            id: text(at(value, "author.id")),
            handle,
            name: text(at(value, "author.name")) ?? handle,
            followers: count(at(value, "author.followers")),
        },
        text: text(value.text) ?? "",
        createdAt: isoTime(count(value.created_timestamp) ?? value.created_at),
        lang: text(value.lang),
        replyTo: replyId || replyHandle ? { id: replyId, handle: replyHandle } : null,
        conversationId: null,
        quoteId: text(at(value, "quote.id")),
        counts: {
            replies: count(value.replies),
            reposts: count(value.reposts ?? value.retweets),
            likes: count(value.likes),
            quotes: count(value.quotes),
            bookmarks: count(value.bookmarks),
            views: count(value.views),
        },
        media: list(at(value, "media.all")).flatMap((entry) => mediaOf(entry) ?? []),
        card: card
            ? {
                  url: card,
                  title: text(at(value, "card.title")) ?? card,
                  description: text(at(value, "card.description")),
              }
            : null,
        poll: pollOf(value.poll),
        article: articleOf(value.article),
        communityNote: text(at(value, "community_note.text")),
        sensitive: value.possibly_sensitive === true,
    };
}

/** One FxTwitter status as a post; null for a tombstone. */
export function fxPost(value: unknown): XPost | null {
    const post = quotedPost(value);
    return post ? { ...post, quote: quotedPost(at(value, "quote")) } : null;
}

/** Every post of a `/2/conversation` answer, the focal post included. */
export function fxPosts(answer: unknown): XPost[] {
    return [at(answer, "status"), ...list(at(answer, "thread")), ...list(at(answer, "replies"))].flatMap(
        (value) => fxPost(value) ?? []
    );
}
