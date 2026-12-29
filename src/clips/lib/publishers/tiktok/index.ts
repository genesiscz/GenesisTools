import { createHash } from "node:crypto";
import { randomBase64Url } from "@genesiscz/utils/ai/oauth/pkce";
import { z } from "zod";
import { checkCaptionLength, checkFile, type FileLimits } from "../caption-parts";
import { PublisherError } from "../http";
import { browserLogin } from "../login";
import type {
    AccountView,
    ConnectedAccount,
    PostContent,
    PostField,
    PostFinding,
    Publisher,
    PublisherContext,
    RemotePost,
} from "../types";
import { askTikTokToken, callTikTok, FAIL_REASONS, TIKTOK_LIVE, type TikTokEndpoints } from "./api";
import { fetchStatus, planParts, sendParts } from "./upload";

const REDIRECT = "http://127.0.0.1:*/callback/";
const MB = 1024 * 1024;

/** https://developers.tiktok.com/doc/content-posting-api-media-requirements, read 2026-12-28. */
const LIMITS: FileLimits = {
    minSec: 1,
    maxSec: 600,
    maxBytes: 4096 * MB,
    minFps: 23,
    maxFps: 60,
    minSide: 360,
    maxWidth: 4096,
    maxHeight: 4096,
    codecs: ["h264", "hevc", "vp8", "vp9"],
};

const AUDIENCES: Record<string, string> = {
    PUBLIC_TO_EVERYONE: "Everyone",
    MUTUAL_FOLLOW_FRIENDS: "Friends",
    FOLLOWER_OF_CREATOR: "Followers",
    SELF_ONLY: "Only me",
};

const userSchema = z.object({
    user: z.object({ open_id: z.string(), display_name: z.string().optional(), username: z.string().optional() }),
});
const creatorSchema = z.object({
    creator_username: z.string(),
    creator_nickname: z.string(),
    privacy_level_options: z.array(z.string()),
    comment_disabled: z.boolean(),
    duet_disabled: z.boolean(),
    stitch_disabled: z.boolean(),
    max_video_post_duration_sec: z.number(),
});
const initSchema = z.object({ publish_id: z.string(), upload_url: z.string() });

const isDirect = (content: PostContent) => content.settings.way === "direct";
const listOf = (value: AccountView["facts"][string] | undefined) => (Array.isArray(value) ? value : []);

function yesNo(input: { id: string; label: string; value: string | undefined; blocked: string | null }): PostField {
    const { id, label, value, blocked } = input;
    return {
        id,
        label,
        help: null,
        options: [
            { id: "no", label: "No", blocked: null },
            { id: "yes", label: "Yes", blocked },
        ],
        // TikTok's rules: these are off until a person switches them on.
        value: value ?? "no",
    };
}

/** `partBytes` is for a test, which sends a small film in as many parts as a real one has. */
export function createTikTok(endpoints: TikTokEndpoints = TIKTOK_LIVE, partBytes?: number): Publisher {
    async function whoIs(
        context: Pick<PublisherContext, "http" | "signal" | "withToken">,
        scopes: string[]
    ): Promise<ConnectedAccount> {
        // The handle needs a scope of its own; without it only the shown name is known.
        const fields = ["open_id", "display_name", ...(scopes.includes("user.info.profile") ? ["username"] : [])];
        const { user } = await context.withToken((token) =>
            callTikTok({
                http: context.http,
                endpoints,
                path: `/v2/user/info/?fields=${fields.join(",")}`,
                what: "TikTok account",
                token,
                schema: userSchema,
                signal: context.signal,
            })
        );
        const handle = user.username ?? null;
        return { accountId: user.open_id, handle, name: user.display_name ?? handle ?? user.open_id, scopes };
    }

    async function init(context: PublisherContext, bytes: number, content: PostContent): Promise<RemotePost> {
        const { chunkSize, count } = planParts(bytes, partBytes);
        const source_info = {
            source: "FILE_UPLOAD",
            video_size: bytes,
            chunk_size: chunkSize,
            total_chunk_count: count,
        };
        const { settings, caption, coverSec, disclosure, madeByAi } = content;
        const direct = isDirect(content);
        const answer = await context.withToken((token) =>
            callTikTok({
                http: context.http,
                endpoints,
                path: direct ? "/v2/post/publish/video/init/" : "/v2/post/publish/inbox/video/init/",
                what: direct ? "TikTok post" : "TikTok draft",
                token,
                body: direct
                    ? {
                          post_info: {
                              title: caption,
                              privacy_level: settings.privacy,
                              disable_comment: settings.comments !== "yes",
                              disable_duet: settings.duet !== "yes",
                              disable_stitch: settings.stitch !== "yes",
                              video_cover_timestamp_ms: Math.round(coverSec * 1000),
                              brand_content_toggle: disclosure === "paid",
                              brand_organic_toggle: disclosure === "own-brand",
                              is_aigc: madeByAi.made,
                          },
                          source_info,
                      }
                    : { source_info },
                schema: initSchema,
                signal: context.signal,
            })
        );
        return {
            id: answer.publish_id,
            data: {
                way: direct ? "direct" : "draft",
                bytes: String(bytes),
                ...(direct ? { privacy: settings.privacy ?? "" } : {}),
            },
            secret: answer.upload_url,
        };
    }

    return {
        id: "tiktok",
        title: "TikTok",
        platforms: ["tiktok"],
        capabilities: {
            posts: true,
            progress: "bytes",
            resumes: true,
            link: true,
            schedules: false,
            review: "An app without TikTok's audit can post only privately (Only me), and TikTok refuses apps for private use. A draft needs no audit, only the sandbox or an approved app.",
        },
        connectMethods: [
            {
                id: "browser",
                title: "Sign in to TikTok in the browser",
                about: "With your own TikTok app (its sandbox is enough for drafts).",
                redirectUrl: REDIRECT,
                fields: [
                    { id: "clientKey", label: "Client key", secret: false, optional: false, ofApp: true, help: null },
                    {
                        id: "clientSecret",
                        label: "Client secret",
                        secret: true,
                        optional: false,
                        ofApp: true,
                        help: null,
                    },
                    {
                        id: "direct",
                        label: "Also allow direct posts? (yes or no)",
                        secret: false,
                        optional: true,
                        ofApp: false,
                        help: "The app needs the scope video.publish. Without an audit such a post is seen by you only.",
                    },
                ],
            },
        ],
        setup: [
            "Make a developer account on developers.tiktok.com and connect an app under Manage apps.",
            "Switch the app to Sandbox and create a sandbox.",
            "Add the products Login Kit and Content Posting API.",
            "Add the scopes user.info.basic, user.info.profile and video.upload (video.publish only for direct posts).",
            `In Login Kit choose Desktop and register the redirect address ${REDIRECT}`,
            "Add your TikTok accounts under Target users. This can take an hour.",
        ],

        async connect(input) {
            const { http, host, signal, values } = input;
            const app = { clientKey: values.clientKey, clientSecret: values.clientSecret };
            const scopes = ["user.info.basic", "user.info.profile", "video.upload"];

            if (/^(yes|y)$/i.test(values.direct ?? "")) {
                scopes.push("video.publish");
            }

            const verifier = randomBase64Url(48);
            const { code, redirectUri } = await browserLogin({
                input,
                title: "TikTok",
                redirectUrl: REDIRECT,
                authorizeUrl: ({ redirectUri, state }) =>
                    `${endpoints.authorize}?${new URLSearchParams({
                        client_key: app.clientKey,
                        response_type: "code",
                        scope: scopes.join(","),
                        redirect_uri: redirectUri,
                        state,
                        // TikTok wants the hash in hex, not in base64url as RFC 7636 says.
                        code_challenge: createHash("sha256").update(verifier).digest("hex"),
                        code_challenge_method: "S256",
                    })}`,
            });
            const { tokens, scopes: granted } = await askTikTokToken({
                http,
                endpoints,
                app,
                grant: { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier },
                now: host.now(),
                signal,
            });

            if (!granted.includes("video.upload")) {
                throw new PublisherError(
                    "The login does not allow uploads (video.upload). Allow it and try again.",
                    "stop"
                );
            }

            const account = await whoIs({ http, signal, withToken: (call) => call(tokens.accessToken) }, granted);
            return { account, tokens, app };
        },

        async refresh({ app, tokens, http, now }) {
            const answer = await askTikTokToken({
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
            const scopes = context.account?.scopes ?? [];
            const user = await whoIs(context, scopes);
            const view = (handle: string | null, facts: AccountView["facts"]): AccountView => ({
                ...user,
                handle,
                url: handle ? `https://www.tiktok.com/@${handle}` : null,
                facts,
            });

            if (!scopes.includes("video.publish")) {
                return view(user.handle, {
                    direct: "The login allows drafts only. Connect again and allow direct posts.",
                });
            }

            try {
                const creator = await context.withToken((token) =>
                    callTikTok({
                        http: context.http,
                        endpoints,
                        path: "/v2/post/publish/creator_info/query/",
                        what: "TikTok posting rights",
                        token,
                        body: {},
                        schema: creatorSchema,
                        signal: context.signal,
                    })
                );
                return view(creator.creator_username, {
                    direct: "",
                    privacy: creator.privacy_level_options,
                    comments: !creator.comment_disabled,
                    duet: !creator.duet_disabled,
                    stitch: !creator.stitch_disabled,
                    maxSec: creator.max_video_post_duration_sec,
                });
            } catch (error) {
                if (!(error instanceof PublisherError) || error.remedy === "reconnect") {
                    throw error;
                }

                // A draft can still go out when TikTok takes no direct post now.
                return view(user.handle, { direct: error.message });
            }
        },

        fields(content, account) {
            const facts = account?.facts ?? {};
            const { settings } = content;
            const blocked = account && !facts.direct ? null : String(facts.direct || "Connect the account first");
            const way: PostField = {
                id: "way",
                label: "How",
                help: "A draft arrives in the inbox of your TikTok app, and you finish it there.",
                options: [
                    { id: "draft", label: "Draft in the TikTok app", blocked: null },
                    { id: "direct", label: "Post directly", blocked },
                ],
                value: settings.way ?? "draft",
            };

            if (!isDirect(content)) {
                return [way];
            }

            const off = (key: string) => (facts[key] === false ? "Switched off in the TikTok settings" : null);
            const paid = content.disclosure === "paid" ? "A paid partnership cannot be private" : null;
            return [
                way,
                {
                    id: "privacy",
                    label: "Who can see it",
                    help: "Without an audit of the app TikTok takes only: Only me.",
                    options: listOf(facts.privacy).map((id) => ({
                        id,
                        label: AUDIENCES[id] ?? id,
                        blocked: id === "SELF_ONLY" ? paid : null,
                    })),
                    // TikTok's rules: no default, a person chooses.
                    value: settings.privacy ?? null,
                },
                yesNo({ id: "comments", label: "Allow comments", value: settings.comments, blocked: off("comments") }),
                yesNo({ id: "duet", label: "Allow duet", value: settings.duet, blocked: off("duet") }),
                yesNo({ id: "stitch", label: "Allow stitch", value: settings.stitch, blocked: off("stitch") }),
            ];
        },

        validate(clip, content, account) {
            const found: PostFinding[] = checkFile("TikTok", clip, LIMITS);
            found.push(...checkCaptionLength("TikTok", content.caption, 2200));
            const most = account?.facts.maxSec;

            if (isDirect(content) && typeof most === "number" && (clip.durationSec ?? 0) > most) {
                found.push({
                    rule: "file",
                    status: "missing",
                    message: `this account may post ${most} seconds, the clip has ${clip.durationSec?.toFixed(1)}`,
                });
            }

            if (content.onScreen.length > 0) {
                found.push({
                    rule: "tiktok-promotion",
                    status: "check",
                    message: `TikTok's rules forbid an app to put links or advertising into the picture, and the programme demands ${content.onScreen.join(", ")}. Posting by hand avoids this.`,
                });
            }

            return found;
        },

        cost: () => null,

        consent(content) {
            const sentences = isDirect(content)
                ? [
                      content.disclosure === "paid"
                          ? "By posting, you agree to TikTok's Branded Content Policy and Music Usage Confirmation."
                          : "By posting, you agree to TikTok's Music Usage Confirmation.",
                      "It can take a few minutes until the post is visible on the profile.",
                  ]
                : [];
            const label = { paid: "Paid partnership", "own-brand": "Promotional content", none: null }[
                content.disclosure ?? "none"
            ];
            return isDirect(content) && label ? [`Your video will be labeled as "${label}".`, ...sentences] : sentences;
        },

        prepare: (context, clip, content) => init(context, clip.bytes, content),

        upload: (context, clip, content, remote, io) =>
            sendParts({
                context,
                endpoints,
                clip,
                remote,
                io,
                partBytes,
                again: () => init(context, clip.bytes, content),
            }),

        // TikTok goes on by itself after the last part.
        publish: async (_, remote) => remote,

        async status(context, remote) {
            const answer = await fetchStatus(context, endpoints, remote.id);
            const postId = (answer.publicaly_available_post_id ?? answer.publicly_available_post_id ?? [])[0] ?? null;

            switch (answer.status) {
                case "PUBLISH_COMPLETE":
                    return {
                        state: "published",
                        message: postId ? null : "TikTok names the link only when the post is public and checked.",
                        postId,
                        onlyMe: remote.data.privacy === "SELF_ONLY",
                    };
                case "SEND_TO_USER_INBOX":
                    return { state: "needs-person", message: "The draft is in the inbox of the TikTok app.", postId };
                case "FAILED": {
                    const reason = answer.fail_reason ?? "no reason given";
                    return { state: "failed", message: `TikTok failed: ${FAIL_REASONS[reason] ?? reason}`, postId };
                }
                case "PROCESSING_UPLOAD": {
                    const whole = (answer.uploaded_bytes ?? 0) >= Number(remote.data.bytes) - 1;
                    return { state: whole ? "processing" : "uploading", message: "TikTok receives the file.", postId };
                }
                default:
                    return { state: "processing", message: "TikTok works on the file.", postId };
            }
        },

        async link(context, { postId }) {
            const handle = context.account?.handle;
            return postId && handle ? `https://www.tiktok.com/@${handle}/video/${postId}` : null;
        },

        afterwards(content) {
            if (isDirect(content)) {
                return [];
            }

            return [
                "Open the TikTok app of this account and tap the message in the inbox.",
                "Paste the caption. A draft arrives without it.",
                ...(content.coverSec > 0 ? [`Choose the cover. The shown picture is at ${content.coverSec} s.`] : []),
                ...(content.disclosure === "paid"
                    ? ["Switch on the label for a paid partnership (Disclose post content)."]
                    : []),
                ...(content.disclosure === "own-brand"
                    ? ["Switch on the label for your own brand (Disclose post content)."]
                    : []),
                // A draft carries only the file, so the label is the person's to set.
                ...(content.madeByAi.made ? ["Switch on the label for AI-generated content."] : []),
                "Choose who can see it, then post.",
            ];
        },
    };
}
