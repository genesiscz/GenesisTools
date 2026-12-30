import { xPostUrl } from "../ref";
import { NO_COUNTS, type XMedia, type XPost, type XQuotedPost } from "../types";
import { containerOf } from "./media";
import { at, count, isoTime, list, text } from "./pick";

function mediaOf(value: unknown): XMedia | null {
    const url = text(at(value, "url"));
    const kind = text(at(value, "type"));

    if (!url || !kind) {
        return null;
    }

    const type = kind === "image" ? "photo" : kind === "gif" ? "gif" : "video";
    const ms = count(at(value, "duration_millis"));

    return {
        type,
        url,
        thumbnail: text(at(value, "thumbnail_url")),
        width: count(at(value, "size.width")),
        height: count(at(value, "size.height")),
        durationSec: ms ? ms / 1000 : null,
        variants: type === "photo" ? [] : [{ url, bitrate: null, container: containerOf(url) ?? "mp4" }],
    };
}

function quotedPost(value: unknown): XQuotedPost | null {
    const id = text(at(value, "tweetID"));
    const handle = text(at(value, "user_screen_name"));

    if (!id || !handle) {
        return null;
    }

    const replyId = text(at(value, "replyingToID"));
    const title = text(at(value, "article.title"));

    return {
        id,
        url: xPostUrl(id, handle),
        author: { id: null, handle, name: text(at(value, "user_name")) ?? handle, followers: null },
        text: text(at(value, "text")) ?? "",
        createdAt: isoTime(count(at(value, "date_epoch"))),
        lang: text(at(value, "lang")),
        replyTo: replyId ? { id: replyId, handle: text(at(value, "replyingTo")) } : null,
        conversationId: text(at(value, "conversationID")),
        quoteId: /\/status\/(\d+)/.exec(text(at(value, "qrtURL")) ?? "")?.[1] ?? null,
        counts: {
            ...NO_COUNTS,
            replies: count(at(value, "replies")),
            reposts: count(at(value, "retweets")),
            likes: count(at(value, "likes")),
        },
        media: list(at(value, "media_extended")).flatMap((entry) => mediaOf(entry) ?? []),
        card: null,
        poll: null,
        article: title ? { title, text: text(at(value, "article.preview_text")) ?? "" } : null,
        communityNote: text(at(value, "communityNote")),
        sensitive: at(value, "possibly_sensitive") === true,
    };
}

/** A vxTwitter answer as a post with its quoted post. */
export function vxPost(value: unknown): XPost | null {
    const post = quotedPost(value);
    return post ? { ...post, quote: quotedPost(at(value, "qrt")) } : null;
}
