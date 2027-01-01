import { createHash } from "node:crypto";
import { randomBase64Url } from "@genesiscz/utils/ai/oauth/pkce";
import { z } from "zod";
import { PublisherError } from "../http";
import { browserLogin } from "../login";
import type { Publisher, PublisherContext } from "../types";
import { askGoogleToken, callYouTube, YOUTUBE_LIVE, type YouTubeEndpoints } from "./api";
import { youtubeConsent, youtubeFields, youtubeFindings } from "./form";
import { openSession, sendVideo } from "./upload";
import { changeVideo, MANAGE_SCOPE, rescheduleVideo, setPicture, studio, videoStatus } from "./video";

const REDIRECT = "http://127.0.0.1:*/callback/";
const SCOPE = "https://www.googleapis.com/auth/youtube";
const UPLOAD_SCOPE = `${SCOPE}.upload`;

const channelSchema = z.object({
    items: z
        .array(
            z.object({
                id: z.string(),
                snippet: z.object({ title: z.string(), customUrl: z.string().optional() }),
                status: z.object({ longUploadsStatus: z.string().optional() }).optional(),
            })
        )
        .default([]),
});

export function createYouTube(endpoints: YouTubeEndpoints = YOUTUBE_LIVE, partBytes?: number): Publisher {
    async function channelOf(context: Pick<PublisherContext, "http" | "signal" | "withToken">) {
        const { items } = await context.withToken((token) =>
            callYouTube({
                http: context.http,
                endpoints,
                path: "/channels",
                query: { part: "snippet,status", mine: "true" },
                what: "YouTube channel",
                token,
                schema: channelSchema,
                signal: context.signal,
            })
        );
        const [channel] = items;

        if (!channel) {
            throw new PublisherError(
                "This Google account has no YouTube channel. Choose the account of the channel, or make a channel on youtube.com.",
                "stop",
                "youtubeSignupRequired"
            );
        }

        return channel;
    }

    return {
        id: "youtube",
        title: "YouTube",
        platforms: ["youtube"],
        capabilities: {
            posts: true,
            progress: "bytes",
            resumes: true,
            link: true,
            schedules: true,
            review: "Not known whether an upload from a project that Google has not approved stays private: Google's revision history says no since 2026-11-02, other Google pages still say yes. The tool compares what YouTube did with what you asked. The app shows Google's warning about an unverified app, and while it is in Testing a login ends after 7 days.",
        },
        connectMethods: [
            {
                id: "browser",
                title: "Sign in with Google in the browser",
                about: "With your own Google Cloud project and a client of the type Desktop app.",
                redirectUrl: REDIRECT,
                fields: [
                    { id: "clientId", label: "Client ID", secret: false, optional: false, ofApp: true, help: null },
                    {
                        id: "clientSecret",
                        label: "Client secret",
                        secret: true,
                        optional: false,
                        ofApp: true,
                        help: null,
                    },
                    {
                        id: "manage",
                        label: "Also allow moving or cancelling a planned video? (yes or no)",
                        secret: false,
                        optional: true,
                        ofApp: false,
                        help: "Needs the wide permission to manage your YouTube account. Without it you do that in YouTube Studio.",
                    },
                ],
            },
        ],
        setup: [
            "Open https://console.cloud.google.com/projectcreate and make a project.",
            "Open https://console.cloud.google.com/apis/library/youtube.googleapis.com and press Enable.",
            "Open https://console.cloud.google.com/auth/overview and set up the consent screen: user type External.",
            "Open https://console.cloud.google.com/auth/audience and press Publish app, or add your Google account as a test user (then a login ends after 7 days).",
            "Open https://console.cloud.google.com/auth/clients, create a client of the type Desktop app, and copy its ID and secret.",
            "Uploads are limited to 100 a day for the project (their own quota). Reading costs 1 unit of 10 000 a day, a picture or a change 50.",
            "A video over 15 minutes, and a picture of your own, need a verified phone number: https://www.youtube.com/verify",
        ],

        async connect(input) {
            const { http, host, signal, values } = input;
            const app = { clientId: values.clientId, clientSecret: values.clientSecret };
            const scopes = [UPLOAD_SCOPE, `${SCOPE}.readonly`];

            if (/^(yes|y)$/i.test(values.manage ?? "")) {
                scopes.push(MANAGE_SCOPE);
            }

            const verifier = randomBase64Url(48);
            const { code, redirectUri } = await browserLogin({
                input,
                title: "Google",
                redirectUrl: REDIRECT,
                authorizeUrl: ({ redirectUri, state }) =>
                    `${endpoints.authorize}?${new URLSearchParams({
                        client_id: app.clientId,
                        redirect_uri: redirectUri,
                        response_type: "code",
                        scope: scopes.join(" "),
                        state,
                        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
                        code_challenge_method: "S256",
                        access_type: "offline",
                        // The person chooses the account each time, so a second channel is not taken by mistake.
                        prompt: "consent select_account",
                    })}`,
            });
            const { tokens, scopes: granted } = await askGoogleToken({
                http,
                endpoints,
                app,
                grant: { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier },
                now: host.now(),
                signal,
            });
            const missing = scopes.filter((scope) => !granted.includes(scope));

            if (missing.length > 0) {
                throw new PublisherError(
                    "Google did not give all the permissions. Tick every box on the consent page and connect again.",
                    "stop",
                    "scope"
                );
            }

            if (!tokens.refreshToken) {
                throw new PublisherError("Google gave no lasting login. Connect again.", "stop", "no-refresh");
            }

            const channel = await channelOf({ http, signal, withToken: (call) => call(tokens.accessToken) });
            const handle = channel.snippet.customUrl?.replace(/^@/, "") ?? null;
            const account = { accountId: channel.id, handle, name: channel.snippet.title, scopes: granted };
            return { account, tokens, app };
        },

        async refresh({ app, tokens, http, now }) {
            const answer = await askGoogleToken({
                http,
                endpoints,
                app,
                grant: { grant_type: "refresh_token", refresh_token: tokens.refreshToken ?? "" },
                now,
                signal: AbortSignal.timeout(60_000),
            });
            // Google sends no new refresh token; the old one stays good.
            return { ...answer.tokens, refreshToken: answer.tokens.refreshToken ?? tokens.refreshToken };
        },

        async account(context) {
            if (!context.account) {
                return null;
            }

            const channel = await channelOf(context);
            const handle = channel.snippet.customUrl?.replace(/^@/, "") ?? null;
            return {
                accountId: channel.id,
                handle,
                name: channel.snippet.title,
                scopes: context.account.scopes,
                url: handle ? `https://www.youtube.com/@${handle}` : `https://www.youtube.com/channel/${channel.id}`,
                facts: { longUploads: channel.status?.longUploadsStatus ?? "" },
            };
        },

        fields: youtubeFields,
        validate: youtubeFindings,
        consent: youtubeConsent,
        cost: () => null,

        prepare: (context, clip, content) =>
            openSession({ context, endpoints, clip, content }).then((remote) => ({
                ...remote,
                data: { ...remote.data, privacy: content.publishAt ? "public" : (content.settings.privacy ?? "") },
            })),

        upload: (context, clip, content, remote, io) =>
            sendVideo({ context, endpoints, clip, content, remote, io, partBytes }),

        async publish(context, remote, io) {
            const { videoId, picture, pictureDone } = remote.data;

            if (!videoId || picture !== "yes" || pictureDone === "yes") {
                return videoId ? { ...remote, id: videoId } : remote;
            }

            let note = "";

            try {
                note = await setPicture(context, endpoints, videoId, await io.picture());
            } catch (error) {
                context.signal.throwIfAborted();
                const why = error instanceof Error ? error.message : String(error);
                note = `The picture was not set: ${why}`;
            }

            const next = { ...remote, id: videoId, data: { ...remote.data, pictureDone: "yes", pictureNote: note } };
            await io.moved(next);
            return next;
        },

        change: {
            allowed: (account) => account?.scopes.includes(MANAGE_SCOPE) ?? false,
            send: (context, remote, content) => changeVideo(context, endpoints, remote, content),
        },
        changePage: ({ data }) => (data.videoId ? studio(data.videoId) : "https://studio.youtube.com/"),

        status: (context, remote) => videoStatus(context, endpoints, remote),

        link: async (_, { postId }) => (postId ? `https://youtu.be/${postId}` : null),

        reschedule: (context, remote, publishAt) => rescheduleVideo(context, endpoints, remote, publishAt),

        afterwards: () => [],
    };
}
