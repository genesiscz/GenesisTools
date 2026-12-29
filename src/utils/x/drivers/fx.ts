import { logger } from "@genesiscz/utils/logger";
import { replyCount, type XPart } from "../conversation";
import { fxPosts } from "../parse/fx";
import { at, text } from "../parse/pick";
import { defineDriver, XBusyError, XGoneError, XLoginNeededError, XRefusedError } from "./define";
import { askJson } from "./http";

const { log } = logger.scoped("x");
const API = "https://api.fxtwitter.com/2";

/**
 * FxTwitter (github.com/FxEmbed/FxEmbed), a free public API: parents, quotes and replies in pages of about 50.
 * It documents 1,000 requests a minute for one address; the budget here stays at half of that.
 */
export const fx = defineDriver({
    label: "FxTwitter's free API: parents, quotes and all replies; it sees which post you read",
    access: "anonymous",
    gives: "all-replies",
    limit: { requests: 500, windowMs: 60_000, parallel: 8 },
    ready: async () => ({ ok: true }),
    async read({ ref, replies }, ctx) {
        const posts: XPart["posts"] = [];
        let cursor: string | null = null;

        for (;;) {
            const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
            let page: unknown;

            try {
                const { status, body } = await askJson(ctx, `${API}/conversation/${ref.id}${query}`);
                const code = Number(at(body, "code") ?? status);
                const reason = text(at(body, "status.reason"));

                if (code === 401 || reason === "private") {
                    throw new XLoginNeededError("the account of this post is private");
                }

                if (code === 404 || code === 410 || reason) {
                    throw new XGoneError(`FxTwitter has no such post (${reason ?? "not found"})`);
                }

                if (code !== 200) {
                    throw new Error(`FxTwitter answered ${code}: ${text(at(body, "message")) ?? "no message"}`);
                }

                page = body;
            } catch (error) {
                ctx.signal.throwIfAborted();

                if (posts.length === 0) {
                    throw error;
                }

                // Later pages are a bonus: a failure in the middle keeps what is already read.
                log.debug({ error, id: ref.id, posts: posts.length }, "a later page of replies failed");
                const limited = error instanceof XBusyError || error instanceof XRefusedError;
                return { posts, allReplies: false, ...(limited ? { stopped: error } : {}) };
            }

            const fresh = fxPosts(page).filter((post) => !posts.some((known) => known.id === post.id));
            posts.push(...fresh);
            cursor = text(at(page, "cursor.bottom"));

            if (!cursor) {
                return { posts, allReplies: true };
            }

            // A page with nothing new and one more cursor would go on for ever, and it proves no end.
            if (fresh.length === 0 || replyCount(ref.id, posts) >= replies) {
                return { posts, allReplies: false };
            }
        }
    },
});
