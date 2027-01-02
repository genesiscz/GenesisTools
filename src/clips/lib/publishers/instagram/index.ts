import { z } from "zod";
import { checkCaptionLength, checkFile, type FileLimits, hashtagsOf, mentionsOf } from "../caption-parts";
import { PublisherError } from "../http";
import { browserLogin } from "../login";
import type { ConnectInput, PostContent, PostFinding, Publisher } from "../types";
import { callGraph, INSTAGRAM_LIVE, type InstagramEndpoints } from "./api";
import { publishReel, readContainer, sendReel } from "./reel";

/** Meta matches the address exactly, so the port is fixed. */
const REDIRECT = "http://localhost:47831/callback/";

/** https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media, read 2026-12-28. */
const LIMITS: FileLimits = {
    minSec: 3,
    maxSec: 900,
    maxBytes: 300_000_000,
    minFps: 23,
    maxFps: 60,
    minSide: 1,
    maxWidth: 1920,
    maxHeight: 4096,
    codecs: ["h264", "hevc"],
};
const MAX_HASHTAGS = 30;
const MAX_MENTIONS = 20;

const profileSchema = z.object({ id: z.string(), username: z.string() });
const accountsSchema = z.object({ data: z.array(profileSchema) });
const quotaSchema = z.object({
    data: z.array(z.object({ quota_usage: z.number(), config: z.object({ quota_total: z.number() }).optional() })),
});
const containerSchema = z.object({ id: z.string(), uri: z.string() });
const tokenSchema = z.object({ access_token: z.string(), expires_in: z.number().optional() });

const SCOPES = ["instagram_basic", "instagram_content_publish"];

export function createInstagram(endpoints: InstagramEndpoints = INSTAGRAM_LIVE, port?: number): Publisher {
    async function findAccount(input: ConnectInput, token: string) {
        const { http, signal, values, expectedHandle } = input;
        const read = (id: string) =>
            callGraph({
                http,
                endpoints,
                path: `/${id}`,
                query: { fields: "id,username" },
                what: "Instagram account",
                token,
                schema: profileSchema,
                signal,
            });

        if (values.accountId) {
            if (!/^\d+$/.test(values.accountId)) {
                throw new PublisherError("The account number holds digits only", "stop", "account-id");
            }

            return read(values.accountId);
        }

        const { data } = await callGraph({
            http,
            endpoints,
            path: "/me/assigned_instagram_accounts",
            query: { fields: "id,username" },
            what: "Instagram accounts",
            token,
            schema: accountsSchema,
            signal,
        });
        const wanted = expectedHandle?.toLowerCase();
        const match =
            data.find((item) => item.username.toLowerCase() === wanted) ?? (data.length === 1 ? data[0] : null);

        if (match) {
            return match;
        }

        if (data.length === 0) {
            throw new PublisherError(
                "Instagram lists no account for this token. Others report this fault too: connect again and give the account number as well.",
                "stop",
                "no-account"
            );
        }

        throw new PublisherError(
            `The token covers ${data.map((item) => `@${item.username}`).join(", ")}. Give the channel one of them as its Instagram account first.`,
            "stop",
            "many-accounts"
        );
    }

    return {
        id: "instagram",
        title: "Instagram",
        platforms: ["instagram"],
        capabilities: {
            posts: true,
            progress: "none",
            resumes: true,
            link: true,
            schedules: false,
            review: null,
        },
        connectMethods: [
            {
                id: "token",
                title: "Paste the token from the Meta dashboard",
                about: "The way that Meta names for your own accounts. It needs no app secret.",
                redirectUrl: null,
                fields: [
                    {
                        id: "accessToken",
                        label: "Access token",
                        secret: true,
                        optional: false,
                        ofApp: false,
                        help: "Shown once under Generate access tokens.",
                    },
                    {
                        id: "accountId",
                        label: "Number of the Instagram account (empty: ask Instagram)",
                        secret: false,
                        optional: true,
                        ofApp: false,
                        help: "Only when Instagram lists no account for the token.",
                    },
                ],
            },
            {
                id: "browser",
                title: "Sign in through Facebook or Instagram in the browser",
                about: "Not proven: Meta's guide asks for an https address, and people report that http://localhost works while the app is in development.",
                redirectUrl: REDIRECT,
                fields: [
                    { id: "appId", label: "Meta app ID", secret: false, optional: false, ofApp: true, help: null },
                    {
                        id: "appSecret",
                        label: "Meta app secret",
                        secret: true,
                        optional: false,
                        ofApp: true,
                        help: null,
                    },
                    {
                        id: "configId",
                        label: "Configuration ID",
                        secret: false,
                        optional: false,
                        ofApp: true,
                        help: "Of the configuration under API setup with Unified login.",
                    },
                    {
                        id: "accountId",
                        label: "Number of the Instagram account (empty: ask Instagram)",
                        secret: false,
                        optional: true,
                        ofApp: false,
                        help: null,
                    },
                ],
            },
        ],
        setup: [
            "Switch the Instagram account to a professional account (business or creator).",
            "Make a business portfolio on business.facebook.com and put the Instagram account into it.",
            "Make an app on developers.facebook.com with the use case Manage messaging & content on Instagram. The portfolio must own it.",
            "Open API setup with Unified login and create a configuration with instagram_basic and instagram_content_publish. Choose a token that never expires.",
            "Under Generate access tokens add the account, accept the invitation on instagram.com and generate the token.",
        ],

        async connect(input) {
            const { http, signal, values, host } = input;

            if (input.method === "token") {
                const found = await findAccount(input, values.accessToken);
                return {
                    account: { accountId: found.id, handle: found.username, name: found.username, scopes: SCOPES },
                    tokens: { accessToken: values.accessToken, expiresAt: null },
                    app: null,
                };
            }

            const { appId, appSecret, configId } = values;
            const { code, redirectUri } = await browserLogin({
                input,
                title: "Instagram",
                redirectUrl: REDIRECT,
                port,
                authorizeUrl: ({ redirectUri, state }) =>
                    `${endpoints.dialog}?${new URLSearchParams({
                        client_id: appId,
                        config_id: configId,
                        redirect_uri: redirectUri,
                        response_type: "code",
                        state,
                        // Else a browser that is signed in to Facebook goes on with that account.
                        prompt: "login",
                    })}`,
            });
            const answer = await callGraph({
                http,
                endpoints,
                path: "/oauth/access_token",
                query: { client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code },
                what: "Instagram login",
                token: null,
                schema: tokenSchema,
                signal,
            });
            const found = await findAccount(input, answer.access_token);
            return {
                account: { accountId: found.id, handle: found.username, name: found.username, scopes: SCOPES },
                tokens: {
                    accessToken: answer.access_token,
                    expiresAt: answer.expires_in ? host.now() + answer.expires_in * 1000 : null,
                },
                app: { appId, appSecret, configId },
            };
        },

        async account(context) {
            const saved = context.account;

            if (!saved) {
                return null;
            }

            const { http, signal } = context;
            const [profile, quota] = await context.withToken((token) =>
                Promise.all([
                    callGraph({
                        http,
                        endpoints,
                        path: `/${saved.accountId}`,
                        query: { fields: "id,username" },
                        what: "Instagram account",
                        token,
                        schema: profileSchema,
                        signal,
                    }),
                    callGraph({
                        http,
                        endpoints,
                        path: `/${saved.accountId}/content_publishing_limit`,
                        query: { fields: "quota_usage,config" },
                        what: "Instagram limit",
                        token,
                        schema: quotaSchema,
                        signal,
                    }),
                ])
            );
            const facts: Record<string, number> = {};
            const used = quota.data[0];

            if (used) {
                facts.used = used.quota_usage;

                if (used.config) {
                    facts.most = used.config.quota_total;
                }
            }

            return {
                ...saved,
                handle: profile.username,
                name: profile.username,
                url: `https://www.instagram.com/${profile.username}/`,
                facts,
            };
        },

        fields: ({ settings }) => [
            {
                id: "feed",
                label: "Show it in the feed too",
                help: "No keeps the reel in the Reels tab only.",
                options: [
                    { id: "yes", label: "Yes", blocked: null },
                    { id: "no", label: "No", blocked: null },
                ],
                value: settings.feed ?? "yes",
            },
        ],

        validate(clip, content, account) {
            const { caption, disclosure } = content;
            const found: PostFinding[] = checkFile("Instagram", clip, LIMITS);
            found.push(...checkCaptionLength("Instagram", caption, 2200));
            const refuse = (rule: string, message: string) => found.push({ rule, status: "missing", message });
            const tags = hashtagsOf(caption).length;
            const names = mentionsOf(caption).length;

            if (clip.indexFirst === false) {
                refuse("file", "the file has its index at the end, and Instagram refuses that. Export the clip again.");
            }

            if (tags > MAX_HASHTAGS) {
                refuse("caption", `Instagram takes ${MAX_HASHTAGS} hashtags, the caption has ${tags}`);
            }

            if (names > MAX_MENTIONS) {
                refuse("caption", `Instagram takes ${MAX_MENTIONS} tagged names, the caption has ${names}`);
            }

            const { used, most } = account?.facts ?? {};

            if (typeof used === "number" && typeof most === "number" && used >= most) {
                refuse("limit", `this account has used its ${most} posts of the last 24 hours`);
            }

            if (disclosure === "own-brand") {
                found.push({
                    rule: "disclosure",
                    status: "check",
                    message: "Instagram has no label for your own brand here, so say it in the caption",
                });
            }

            return found;
        },

        consent: () => ["The reel is public as soon as it is posted. Instagram has no draft for apps."],
        cost: () => null,

        prepare: async (context, _, content: PostContent) => {
            const { caption, coverSec, disclosure, settings, madeByAi } = content;
            const container = await context.withToken((token) =>
                callGraph({
                    http: context.http,
                    endpoints,
                    path: `/${context.account?.accountId}/media`,
                    what: "Instagram upload place",
                    token,
                    body: {
                        media_type: "REELS",
                        upload_type: "resumable",
                        caption,
                        thumb_offset: Math.round(coverSec * 1000),
                        // Meta's guide for local files does not list this field, so it goes out only when it is needed.
                        ...(settings.feed === "no" ? { share_to_feed: false } : {}),
                        ...(disclosure === "paid" ? { is_paid_partnership: true } : {}),
                        // Instagram cannot add this label after the post.
                        ...(madeByAi.made ? { is_ai_generated: true } : {}),
                    },
                    schema: containerSchema,
                    signal: context.signal,
                })
            );
            return { id: container.id, data: { uri: container.uri }, secret: null };
        },

        upload: (context, clip, _, remote, io) => sendReel({ context, endpoints, clip, remote, io }),
        publish: (context, remote, io) => publishReel({ context, endpoints, remote, io }),

        async status(context, remote) {
            const { mediaId, issue, outAt } = remote.data;

            if (mediaId) {
                const message =
                    issue === "CAPTION_NOT_ATTACHED"
                        ? "The reel is public WITHOUT its caption. Add the caption in the Instagram app."
                        : (issue ?? null);
                return { state: "published", message, postId: mediaId, outAt: outAt || null };
            }

            const { status_code: code, status } = await readContainer(context, endpoints, remote.id);

            if (code === "PUBLISHED") {
                return {
                    state: "published",
                    message: "The reel is public, but its link is not known. Add it by hand.",
                    postId: null,
                };
            }

            if (code === "ERROR" || code === "EXPIRED") {
                return { state: "failed", message: `Instagram: ${(status ?? code).slice(0, 200)}`, postId: null };
            }

            return { state: "uploading", message: "Not public yet. Run the post again to finish it.", postId: null };
        },

        async link(context, { postId }) {
            if (!postId) {
                return null;
            }

            const { permalink } = await context.withToken((token) =>
                callGraph({
                    http: context.http,
                    endpoints,
                    path: `/${postId}`,
                    query: { fields: "permalink" },
                    what: "Instagram link",
                    token,
                    schema: z.object({ permalink: z.string().url() }),
                    signal: context.signal,
                })
            );
            return permalink;
        },

        afterwards: () => [],
    };
}
