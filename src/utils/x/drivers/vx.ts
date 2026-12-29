import { at, text } from "../parse/pick";
import { vxPost } from "../parse/vx";
import { defineDriver, XGoneError } from "./define";
import { askJson } from "./http";

/**
 * vxTwitter (github.com/dylanpdx/BetterTwitFix), run by other people than FxTwitter, so one can refuse while the other
 * answers. It gives one post with its media and its quoted post, and no replies. It names no limit; one a second is
 * kind. A user agent that claims to be a browser gets a bot page here, so none is sent.
 */
export const vx = defineDriver({
    label: "vxTwitter's free API: one post with its media and its quote, no replies",
    access: "anonymous",
    gives: "post",
    limit: { requests: 60, windowMs: 60_000, parallel: 4 },
    ready: async () => ({ ok: true }),
    async read({ ref }, ctx) {
        const { status, body } = await askJson(ctx, `https://api.vxtwitter.com/Twitter/status/${ref.id}`);
        const post = vxPost(body);

        if (!post) {
            const why = text(at(body, "error")) ?? `HTTP ${status}`;

            // For a deleted, private or suspended post it answers 200 with a page of its own.
            if (status === 404 || (status === 200 && body === undefined)) {
                throw new XGoneError(`vxTwitter has no such post (${why})`, false);
            }

            throw new Error(`vxTwitter did not give the post (${why})`);
        }

        return { posts: [post], allReplies: false };
    },
});
