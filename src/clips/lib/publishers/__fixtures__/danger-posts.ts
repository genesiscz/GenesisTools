import { SafeJSON } from "@genesiscz/utils/json";
import { connectAccount } from "../accounts";
import { type PostRequest, previewPost } from "../post-preview";
import { startPost } from "../posting";
import { CHANNEL_ID, CLIP_ID } from "../test-posting";
import type { Platform } from "../types";
import type { DangerWorld } from "./danger-world";

export const signal = new AbortController().signal;
export const run = { signal, progress: () => {} };
export const HOUR = 3_600_000;

export const wanted = (platform: Platform): PostRequest => ({
    clipId: CLIP_ID,
    channelId: CHANNEL_ID,
    platform,
    caption: "That was close #clips",
    title: "The close call",
    ...(platform === "youtube" ? { settings: { privacy: "public", kids: "no" } } : {}),
});

/** What a person and the clock do in a dangerous moment. `world` is asked each time, because each test has its own. */
export function dangerPosts(world: () => DangerWorld) {
    const logins = {
        x: { method: "browser", values: () => ({ clientId: "fake-id" }) },
        youtube: { method: "browser", values: () => ({ clientId: "fake-id", clientSecret: "fake-secret" }) },
        tiktok: { method: "browser", values: () => ({ clientKey: "fake-key", clientSecret: "fake-client-secret" }) },
        instagram: { method: "token", values: () => ({ accessToken: world().posting.sites.instagram.token }) },
    };

    /** The request of each site that makes the video exist there, and how many exist. */
    const sites = [
        ["x", /\/2\/tweets$/, () => world().posting.sites.x.posts.length],
        ["youtube", /\/session\//, () => world().posting.sites.youtube.videos],
        ["tiktok", /\/tt\/upload\//, () => world().posting.sites.tiktok.uploads],
        ["instagram", /\/media_publish$/, () => world().posting.sites.instagram.published],
    ] as const;

    return {
        sites,
        connect(platform: keyof typeof logins) {
            const { method, values } = logins[platform];
            const request = { publisher: platform, channelId: CHANNEL_ID, platform, method, values: values() };
            return connectAccount(world().posting.deps, request, { signal, say: () => {} });
        },
        /** The person looks again and clicks, or plans it with a time. */
        async click(asked: PostRequest) {
            const { deps } = world().posting;
            const { preview } = await previewPost(deps, asked, signal);
            return startPost(deps, { ...asked, fingerprint: preview.fingerprint }, run);
        },
        later: () => new Date(world().posting.deps.host.now() + HOUR).toISOString(),
        sender: (asked: PostRequest | null) => world().spawn("danger-sender.ts", [SafeJSON.stringify(asked)]),
    };
}
