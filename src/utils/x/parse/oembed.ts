import { decodeEntities } from "@genesiscz/utils/feed/parse";
import { xPostUrl } from "../ref";
import { NO_COUNTS, type XPost } from "../types";
import { at, text } from "./pick";

/** X's official embed: the author and the text. Links stay X's short links, and no media is named. */
export function oembedPost(id: string, value: unknown): XPost | null {
    const html = text(at(value, "html"));
    const handle = /(?:x|twitter)\.com\/([A-Za-z0-9_]+)/.exec(text(at(value, "author_url")) ?? "")?.[1];
    const paragraph = /<p[^>]*>([\s\S]*?)<\/p>/.exec(html ?? "")?.[1];

    if (!handle || paragraph === undefined) {
        return null;
    }

    return {
        id,
        url: xPostUrl(id, handle),
        author: { id: null, handle, name: text(at(value, "author_name")) ?? handle, followers: null },
        text: decodeEntities(paragraph.replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "")),
        createdAt: null,
        lang: null,
        replyTo: null,
        conversationId: null,
        quoteId: null,
        counts: { ...NO_COUNTS },
        media: [],
        card: null,
        poll: null,
        article: null,
        communityNote: null,
        sensitive: false,
        quote: null,
    };
}
