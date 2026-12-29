import type { XBusyError, XRefusedError } from "./drivers/define";
import type { XConversation, XPost, XQuotedPost } from "./types";

/** What one driver read: posts in any order, and whether X has more replies than these. */
export interface XPart {
    posts: XPost[];
    /** true: these are all the replies X shows. false: there are more, or the driver cannot tell. */
    allReplies: boolean;
    /** Why the driver stopped before it had as many replies as asked. A refusal rests it, as one at the start does. */
    stopped?: XBusyError | XRefusedError;
}

function richer<T>(a: T | null, b: T | null): T | null {
    return a ?? b;
}

function longer(a: string, b: string): string {
    return b.length > a.length ? b : a;
}

function mergeQuoted<P extends XQuotedPost>(a: P, b: P): P {
    return {
        ...a,
        author: {
            ...a.author,
            id: richer(a.author.id, b.author.id),
            followers: richer(a.author.followers, b.author.followers),
        },
        text: longer(a.text, b.text),
        createdAt: richer(a.createdAt, b.createdAt),
        lang: richer(a.lang, b.lang),
        replyTo: a.replyTo?.id ? a.replyTo : richer(b.replyTo, a.replyTo),
        conversationId: richer(a.conversationId, b.conversationId),
        quoteId: richer(a.quoteId, b.quoteId),
        counts: {
            replies: richer(a.counts.replies, b.counts.replies),
            reposts: richer(a.counts.reposts, b.counts.reposts),
            likes: richer(a.counts.likes, b.counts.likes),
            quotes: richer(a.counts.quotes, b.counts.quotes),
            bookmarks: richer(a.counts.bookmarks, b.counts.bookmarks),
            views: richer(a.counts.views, b.counts.views),
        },
        media:
            b.media.length > a.media.length ||
            b.media.some((item, index) => item.variants.length > (a.media[index]?.variants.length ?? 0))
                ? b.media
                : a.media,
        card: richer(a.card, b.card),
        poll: richer(a.poll, b.poll),
        article: b.article && b.article.text.length > (a.article?.text.length ?? -1) ? b.article : a.article,
        communityNote: richer(a.communityNote, b.communityNote),
        sensitive: a.sensitive || b.sensitive,
    };
}

/** Two readings of one post: the first one's facts, filled up with what only the second one knows. */
export function mergePost(a: XPost, b: XPost): XPost {
    const quote =
        a.quote && b.quote && a.quote.id === b.quote.id ? mergeQuoted(a.quote, b.quote) : (a.quote ?? b.quote);
    return { ...mergeQuoted(a, b), quote };
}

export function mergeParts(a: XPart, b: XPart): XPart {
    const byId = new Map(a.posts.map((post) => [post.id, post]));

    for (const post of b.posts) {
        const known = byId.get(post.id);
        byId.set(post.id, known ? mergePost(known, post) : post);
    }

    return { posts: [...byId.values()], allReplies: a.allReplies || b.allReplies };
}

export interface XTree extends Pick<XConversation, "post" | "parents" | "thread" | "replies"> {
    coverage: Omit<XConversation["coverage"], "media">;
}

/** Sorts a driver's posts into parents, the author's own thread and replies; null when the asked post is not there. */
export function arrange(id: string, part: XPart): XTree | null {
    const byId = new Map(part.posts.map((post) => [post.id, post]));
    const post = byId.get(id);

    if (!post) {
        return null;
    }

    const parents: XPost[] = [];
    const placed = new Set([id]);
    let above = post.replyTo?.id ?? null;

    while (above && !placed.has(above)) {
        const parent = byId.get(above);

        if (!parent) {
            break;
        }

        parents.unshift(parent);
        placed.add(above);
        above = parent.replyTo?.id ?? null;
    }

    const thread: XPost[] = [];
    let last = post;

    for (;;) {
        const next = part.posts.find(
            (candidate) =>
                !placed.has(candidate.id) &&
                candidate.replyTo?.id === last.id &&
                candidate.author.handle === post.author.handle
        );

        if (!next) {
            break;
        }

        thread.push(next);
        placed.add(next.id);
        last = next;
    }

    const replies = part.posts.filter((candidate) => {
        if (placed.has(candidate.id) || candidate.replyTo === null) {
            return false;
        }

        return !post.conversationId || !candidate.conversationId || candidate.conversationId === post.conversationId;
    });
    const reported = post.counts.replies;

    return {
        post,
        parents,
        thread,
        replies,
        coverage: {
            parents: above === null,
            replies: part.allReplies || reported === 0,
            repliesReported: reported,
        },
    };
}

/** How many of the posts answer the asked one, directly or further down. Its parents do not count. */
export function replyCount(id: string, posts: XPost[]): number {
    const tree = arrange(id, { posts, allReplies: false });
    return tree ? tree.thread.length + tree.replies.length : 0;
}
