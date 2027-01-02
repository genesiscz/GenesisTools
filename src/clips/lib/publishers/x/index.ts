import { createHash } from "node:crypto";
import { randomBase64Url } from "@genesiscz/utils/ai/oauth/pkce";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { checkFile, type FileLimits } from "../caption-parts";
import { PublisherError } from "../http";
import { browserLogin } from "../login";
import { linksIn, textCounters, X_LIMITS } from "../post-text";
import type {
    AccountView,
    PostContent,
    PostFinding,
    Publisher,
    PublisherContext,
    RemotePost,
    UploadIo,
} from "../types";
import { askXToken, callX, X_LIVE, X_PRICES, type XEndpoints } from "./api";
import { openMedia, sendMedia } from "./upload";

/** X matches the address exactly, so the port is fixed. It wants 127.0.0.1, not localhost. */
const REDIRECT = "http://127.0.0.1:47832/callback/";
const SCOPES = ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"];
/** One look at the account costs money, so the answer is kept this long. */
const ACCOUNT_KEPT_MS = 10 * 60_000;
const MB = 1024 * 1024;

/** https://docs.x.com/x-api/media/quickstart/best-practices, read 2026-12-28. */
const limits = (premium: boolean): FileLimits => ({
    minSec: 1,
    maxSec: premium ? 6 * 3600 : 20 * 60,
    maxBytes: premium ? 16 * 1024 * MB : 512 * MB,
    minFps: 1,
    maxFps: 60,
    minSide: 32,
    maxWidth: 4096,
    maxHeight: 4096,
    codecs: ["h264"],
});

const userSchema = z.object({
    data: z.object({
        id: z.string(),
        username: z.string(),
        name: z.string(),
        verified: z.boolean().optional(),
        subscription_type: z.string().optional(),
    }),
});
const postSchema = z.object({ data: z.object({ id: z.string() }) });
const timelineSchema = z.object({
    data: z
        .array(
            z.object({
                id: z.string(),
                created_at: z.string().optional(),
                attachments: z.object({ media_keys: z.array(z.string()).optional() }).optional(),
            })
        )
        .default([]),
});

const REPLIES: Record<string, string> = {
    everyone: "Everyone",
    following: "Accounts you follow",
    mentionedUsers: "Only the accounts you mention",
    verified: "Verified accounts",
};

const price = (amount: number) => `$${amount.toFixed(3)}`;
const priceOf = (caption: string) => (linksIn(caption).length > 0 ? X_PRICES.postWithLink : X_PRICES.post);
const premiumOf = (account: AccountView | null) => account?.facts.premium === true;

export function createX(endpoints: XEndpoints = X_LIVE, port?: number, partBytes?: number): Publisher {
    const seen = new Map<string, { at: number; view: AccountView }>();

    async function whoIs(context: Pick<PublisherContext, "http" | "signal" | "withToken">) {
        const { data } = await context.withToken((token) =>
            callX({
                http: context.http,
                endpoints,
                path: "/2/users/me?user.fields=verified,subscription_type",
                what: "X account",
                token,
                schema: userSchema,
                signal: context.signal,
            })
        );
        const premium = data.verified === true || !["", "none"].includes((data.subscription_type ?? "").toLowerCase());
        return { ...data, premium };
    }

    /** A lost answer: the last posts of the account say whether this clip is one of them. */
    async function findPost(
        context: PublisherContext,
        remote: RemotePost
    ): Promise<{ id: string; at: string | null } | null> {
        const user = context.account?.accountId;

        if (!user) {
            return null;
        }

        const { data } = await context.withToken((token) =>
            callX({
                http: context.http,
                endpoints,
                path: `/2/users/${user}/tweets?max_results=10&tweet.fields=attachments,created_at`,
                what: "X posts of the account",
                token,
                schema: timelineSchema,
                signal: context.signal,
            })
        );
        const mine = data.find((post) => post.attachments?.media_keys?.includes(remote.data.mediaKey ?? ""));
        return mine ? { id: mine.id, at: mine.created_at ?? null } : null;
    }

    async function sendPost(
        context: PublisherContext,
        remote: RemotePost,
        io: Pick<UploadIo, "sending" | "refused" | "has">
    ): Promise<RemotePost> {
        const { text, reply, ai, paid, key } = remote.data;
        const asked = { ...remote, data: { ...remote.data, asked: "yes" } };
        // Saved before the call: from here on the post may exist.
        await io.sending(true, asked);
        const body = {
            text,
            media: { media_ids: [remote.id] },
            ...(reply && reply !== "everyone" ? { reply_settings: reply } : {}),
            ...(ai === "yes" ? { made_with_ai: true } : {}),
            ...(paid === "yes" ? { paid_partnership: true } : {}),
        };

        try {
            const { data } = await context.withToken((token) =>
                callX({
                    http: context.http,
                    endpoints,
                    path: "/2/tweets",
                    method: "POST",
                    headers: { "Content-Type": "application/json", "Idempotency-Key": key ?? remote.id },
                    body: SafeJSON.stringify(body),
                    what: "X post",
                    token,
                    schema: postSchema,
                    signal: context.signal,
                })
            );
            const outAt = new Date(context.host.now()).toISOString();
            const done = { ...asked, data: { ...asked.data, postId: data.id, outAt } };
            await io.has(done);
            return done;
        } catch (error) {
            if (!(error instanceof PublisherError)) {
                throw error;
            }

            // A clear refusal means that nothing was posted; a cut or a fault of X does not.
            if (error.code === "network" || /^5\d\d$/.test(error.code ?? "") || error.code === "shape") {
                throw new PublisherError(
                    `X may have posted it: its answer was lost. Nothing is sent again. Look on the profile, or ask with: ${toolCommand("clips posts")} --refresh`,
                    "unknown",
                    error.code
                );
            }

            await io.refused({ ...remote, data: { ...remote.data, asked: "" } });
            throw error;
        }
    }

    return {
        id: "x",
        title: "X",
        platforms: ["x"],
        capabilities: {
            posts: true,
            progress: "bytes",
            resumes: true,
            link: true,
            schedules: false,
            asksCost: true,
            review: `No review. The API is paid: ${price(X_PRICES.post)} a post, ${price(X_PRICES.postWithLink)} a post with a link, ${price(X_PRICES.accountRead)} to look at the account (prices of 2026-12-28). You buy credits first.`,
        },
        connectMethods: [
            {
                id: "browser",
                title: "Sign in to X in the browser",
                about: "With your own app at console.x.com (a Native App, no secret).",
                redirectUrl: REDIRECT,
                fields: [
                    {
                        id: "clientId",
                        label: "OAuth 2.0 client ID",
                        secret: false,
                        optional: false,
                        ofApp: true,
                        help: null,
                    },
                ],
            },
        ],
        setup: [
            "Open https://console.x.com and make a project and an app for your own use.",
            "Buy a few dollars of credits (Billing). The API is paid per call; a post costs $0.015.",
            "In the app's User authentication settings choose Read and write, and the type Native App.",
            `Add the callback address ${REDIRECT} exactly, and any website address that you own.`,
            "Copy the OAuth 2.0 Client ID (not the API key).",
        ],

        async connect(input) {
            const { http, host, signal, values } = input;
            const app = { clientId: values.clientId };
            const verifier = randomBase64Url(48);
            const { code, redirectUri } = await browserLogin({
                input,
                title: "X",
                redirectUrl: REDIRECT,
                port,
                authorizeUrl: ({ redirectUri, state }) =>
                    `${endpoints.authorize}?${new URLSearchParams({
                        response_type: "code",
                        client_id: app.clientId,
                        redirect_uri: redirectUri,
                        scope: SCOPES.join(" "),
                        state,
                        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
                        code_challenge_method: "S256",
                    })}`,
            });
            const { tokens, scopes } = await askXToken({
                http,
                endpoints,
                app,
                grant: { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier },
                now: host.now(),
                signal,
            });

            if (!scopes.includes("tweet.write") || !tokens.refreshToken) {
                throw new PublisherError("X did not allow posting. Allow it and connect again.", "stop", "scope");
            }

            const user = await whoIs({ http, signal, withToken: (call) => call(tokens.accessToken) });
            return { account: { accountId: user.id, handle: user.username, name: user.name, scopes }, tokens, app };
        },

        async refresh({ app, tokens, http, now }) {
            const answer = await askXToken({
                http,
                endpoints,
                app,
                grant: { grant_type: "refresh_token", refresh_token: tokens.refreshToken ?? "" },
                now,
                signal: AbortSignal.timeout(60_000),
            });
            return answer.tokens;
        },

        async account(context) {
            const saved = context.account;

            if (!saved) {
                return null;
            }

            const known = seen.get(saved.accountId);

            if (known && context.host.now() - known.at < ACCOUNT_KEPT_MS) {
                return known.view;
            }

            const user = await whoIs(context);
            const view = {
                accountId: user.id,
                handle: user.username,
                name: user.name,
                scopes: saved.scopes,
                url: `https://x.com/${user.username}`,
                facts: { premium: user.premium },
            };
            seen.set(saved.accountId, { at: context.host.now(), view });
            return view;
        },

        fields: ({ settings }) => [
            {
                id: "reply",
                label: "Who can reply",
                help: null,
                options: Object.entries(REPLIES).map(([id, label]) => ({ id, label, blocked: null })),
                value: settings.reply ?? "everyone",
            },
        ],

        validate(clip, content, account) {
            const premium = premiumOf(account);
            const { caption } = content;
            const found: PostFinding[] = checkFile("X", clip, limits(premium));
            const note = (rule: string, status: PostFinding["status"], message: string) =>
                found.push({ rule, status, message });

            for (const { used, max } of textCounters({ platform: "x", title: "", caption, tags: [], premium })) {
                if (used > max) {
                    const hint = premium ? "" : ` (Premium takes ${X_LIMITS.premiumChars})`;
                    note("caption", "missing", `X counts ${used} characters, this account may write ${max}${hint}`);
                }
            }

            const links = linksIn(caption);

            if (links.length > 0) {
                note(
                    "cost",
                    "check",
                    `the text holds a link (${links[0]}), so X charges ${price(X_PRICES.postWithLink)} instead of ${price(X_PRICES.post)}`
                );
            }

            if ((clip.width ?? 0) > 1280 || (clip.height ?? 0) > 1024) {
                note(
                    "file",
                    "check",
                    "X's page names 1280x1024 as the largest size and also lets subscribers upload 1080p. A larger movie is not tested."
                );
            }

            if (!premium && (clip.durationSec ?? 0) > 140) {
                note(
                    "file",
                    "check",
                    "X's help page says 140 seconds without Premium, its API page says 20 minutes. X decides when it posts."
                );
            }

            return found;
        },

        cost: ({ caption }) => ({
            usd: priceOf(caption),
            why: linksIn(caption).length > 0 ? "a post with a link" : "a post",
        }),

        consent: (content) => [
            `X charges ${price(priceOf(content.caption))} for this post${linksIn(content.caption).length > 0 ? " because it holds a link" : ""}. Looking at the account costs ${price(X_PRICES.accountRead)}.`,
        ],

        prepare: (context, clip, content: PostContent) => {
            const post = {
                text: content.caption,
                reply: content.settings.reply ?? "everyone",
                ai: content.madeByAi.made ? "yes" : "no",
                paid: content.disclosure === "paid" ? "yes" : "no",
                key: createHash("sha256")
                    .update(`${context.account?.accountId}\n${clip.path}\n${content.caption}`)
                    .digest("hex"),
            };
            return openMedia({ context, endpoints, clip, post });
        },

        upload(context, clip, content, remote, io) {
            const again = () => this.prepare(context, clip, content);
            return sendMedia({ context, endpoints, clip, remote, io, again, partBytes });
        },

        async publish(context, remote, io) {
            if (remote.data.postId) {
                return remote;
            }

            if (remote.data.asked !== "yes" && !io.mayBeWhole) {
                return sendPost(context, remote, io);
            }

            const post = await findPost(context, remote);

            if (!post) {
                throw new PublisherError(
                    "It was asked for before, and it is not among the last posts of the account. Nothing is sent again: look on the profile.",
                    "unknown",
                    "asked"
                );
            }

            const found = { ...remote, data: { ...remote.data, postId: post.id, outAt: post.at ?? "" } };
            await io.has(found);
            return found;
        },

        async status(context, remote) {
            const { postId, outAt, asked } = remote.data;
            const known = postId ? { id: postId, at: outAt || null } : null;
            const post = known ?? (asked === "yes" ? await findPost(context, remote) : null);

            if (post) {
                return { state: "published", message: null, postId: post.id, outAt: post.at };
            }

            // It was asked for and is not to be seen. That is no proof that it did not go out, so no new post follows.
            if (asked === "yes") {
                throw new PublisherError(
                    "The post was asked for, and it is not among the last posts of the account. Look on the profile.",
                    "unknown",
                    "asked"
                );
            }

            return { state: "uploading", message: "X has not posted it.", postId: null };
        },

        async link(context, { postId }) {
            const handle = context.account?.handle;
            return postId && handle ? `https://x.com/${handle}/status/${postId}` : null;
        },

        afterwards: () => [],
    };
}
