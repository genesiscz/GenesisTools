import { oembedPost } from "../parse/oembed";
import { xPostUrl } from "../ref";
import { defineDriver, XGoneError } from "./define";
import { askJson } from "./http";

/** X's official embed door: always open, but only the author and the text. The last one to ask before a browser. */
export const oembed = defineDriver({
    label: "X's official embed door: the author and the text only",
    access: "anonymous",
    gives: "text",
    limit: { requests: 60, windowMs: 60_000, parallel: 4 },
    ready: async () => ({ ok: true }),
    async read({ ref }, ctx) {
        const { status, body } = await askJson(
            ctx,
            `https://publish.x.com/oembed?omit_script=1&url=${encodeURIComponent(xPostUrl(ref.id))}`
        );
        const post = oembedPost(ref.id, body);

        if (!post) {
            if (status === 404 || status === 403) {
                throw new XGoneError(`X's embed door has no such post (HTTP ${status})`, false);
            }

            throw new Error(`X's embed door did not give the post (HTTP ${status})`);
        }

        return { posts: [post], allReplies: false };
    },
});
