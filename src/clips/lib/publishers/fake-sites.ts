import { createHash } from "node:crypto";
import { SafeJSON } from "@genesiscz/utils/json";
import { FakeX } from "./fake-x";
import { FakeYouTube } from "./fake-youtube";
import type { InstagramEndpoints } from "./instagram/api";
import type { TikTokEndpoints } from "./tiktok/api";
import type { XEndpoints } from "./x/api";
import type { YouTubeEndpoints } from "./youtube/api";

/**
 * TikTok and Instagram (YouTube and X in files of their own) as their documents describe them (read 2026-12-28), on this Mac only. A test changes the public
 * fields to get the documented faults. Nothing here is a real token.
 */
/** drop: the request never reaches the site. lose: the site does it, and the answer never comes. */
export interface Hold {
    path: RegExp;
    mode: "drop" | "lose";
    reached: () => void;
    gate: Promise<void>;
}

export class FakeSites {
    readonly server: ReturnType<typeof Bun.serve> | null;
    /** The next request whose path fits waits for `release`, so that a test can kill the sender at that step. */
    held: Hold | null = null;
    readonly calls: string[] = [];
    /** Drops the connection of the next so many file parts after they arrived. */
    cutUploads = 0;
    accessToken = "act.fake-access-token-0000000000000000000000000001";
    refreshToken = "rft.fake-refresh-token-000000000000000000000000001";
    refreshes = 0;
    readonly youtube = new FakeYouTube(() => `${this.base}/yt`);
    readonly x = new FakeX();
    tiktok = {
        handle: "mixed.one",
        openId: "open-1",
        scopes: "user.info.basic,user.info.profile,video.upload,video.publish",
        initError: "",
        status: "PROCESSING_UPLOAD",
        postIds: "",
        received: 0,
        size: 0,
        parts: [] as number[],
        body: null as unknown,
        challenge: "",
        /** The upload address with this number has ended. */
        endedUpload: -1,
        uploads: 0,
        /** Files that arrived whole. Each one is a draft or a post. */
        wholes: 0,
        /** The state after the last part. */
        afterWhole: "SEND_TO_USER_INBOX",
    };
    instagram = {
        token: "EAAGfaketoken0000000000000000000000000000000000001",
        listed: true,
        used: 2,
        status: "IN_PROGRESS",
        received: 0,
        body: null as unknown,
        published: 0,
        /** The reel is published, but the answer never arrives. */
        loseAnswer: false,
        /** With `loseAnswer`: the container still says that it waits to be published. */
        saysFinished: false,
        /** Only so many bytes of the first upload arrive. */
        cutAt: 0,
    };

    /** With `remote` this object serves nothing: another process runs the sites there. */
    constructor(private readonly remote?: string) {
        this.server = remote
            ? null
            : Bun.serve({
                  port: 0,
                  hostname: "127.0.0.1",
                  maxRequestBodySize: 200_000_000,
                  fetch: (request) => this.answerOrHold(request),
              });
    }

    holdAt(path: RegExp, mode: Hold["mode"]): { reached: Promise<void>; release: () => void } {
        const reached = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        this.held = { path, mode, reached: () => reached.resolve(), gate: gate.promise };
        return { reached: reached.promise, release: () => gate.resolve() };
    }

    private async answerOrHold(request: Request): Promise<Response> {
        const hold = this.held?.path.test(new URL(request.url).pathname) ? this.held : null;

        if (!hold) {
            return this.answer(request);
        }

        this.held = null;

        if (hold.mode === "lose") {
            const done = await this.answer(request);
            hold.reached();
            await hold.gate;
            return done;
        }

        hold.reached();
        await hold.gate;
        return new Response(null, { status: 503 });
    }

    private get base(): string {
        return this.remote ?? `http://127.0.0.1:${this.server?.port}`;
    }

    get address(): string {
        return this.base;
    }

    private readonly isOwn = (url: URL) => url.origin === this.base;

    get tiktokEndpoints(): TikTokEndpoints {
        return { authorize: `${this.base}/tt/authorize`, api: `${this.base}/tt`, isUploadUrl: this.isOwn };
    }

    get youtubeEndpoints(): YouTubeEndpoints {
        const yt = `${this.base}/yt`;
        return {
            authorize: `${yt}/authorize`,
            token: `${yt}/token`,
            api: `${yt}/v3`,
            upload: `${yt}/upload`,
            isUploadUrl: this.isOwn,
        };
    }

    get xEndpoints(): XEndpoints {
        return { authorize: `${this.base}/x/authorize`, api: `${this.base}/x` };
    }

    get instagramEndpoints(): InstagramEndpoints {
        return { dialog: `${this.base}/ig/dialog`, graph: `${this.base}/ig`, isUploadUrl: this.isOwn };
    }

    count(path: string): number {
        return this.calls.filter((call) => call.includes(path)).length;
    }

    private async answer(request: Request): Promise<Response> {
        const url = new URL(request.url);
        this.calls.push(`${request.method} ${url.pathname}`);

        if (url.pathname.startsWith("/yt/")) {
            return this.youtube.answer(request, url, url.pathname.slice(3));
        }

        if (url.pathname.startsWith("/x/")) {
            return this.x.answer(request, url, url.pathname.slice(2));
        }

        if (url.pathname.endsWith("/authorize") || url.pathname.endsWith("/dialog")) {
            this.tiktok.challenge = url.searchParams.get("code_challenge") ?? "";
            const back = new URL(url.searchParams.get("redirect_uri") ?? "");
            back.searchParams.set("code", "fake-code");
            back.searchParams.set("state", url.searchParams.get("state") ?? "");
            return Response.redirect(back.toString(), 302);
        }

        return url.pathname.startsWith("/tt/") ? this.tiktokAnswer(request, url) : this.instagramAnswer(request, url);
    }

    private ok(data: unknown): Response {
        return Response.json({ data, error: { code: "ok", message: "", log_id: "1" } });
    }

    private refuse(code: string, status: number): Response {
        return Response.json({ error: { code, message: "fake", log_id: "1" } }, { status });
    }

    private async tiktokAnswer(request: Request, url: URL): Promise<Response> {
        const { tiktok } = this;
        const path = url.pathname.slice(3);

        if (path === "/v2/oauth/token/") {
            const form = new URLSearchParams(await request.text());
            const verifier = createHash("sha256")
                .update(form.get("code_verifier") ?? "")
                .digest("hex");
            const first = form.get("grant_type") === "authorization_code" && verifier === tiktok.challenge;
            const again = form.get("grant_type") === "refresh_token" && form.get("refresh_token") === this.refreshToken;

            if (!first && !again) {
                return Response.json(
                    { error: "invalid_grant", error_description: "fake", log_id: "1" },
                    { status: 400 }
                );
            }

            if (again) {
                // The old refresh token stops at once, as the document says.
                this.refreshes++;
                this.accessToken = `act.fake-access-token-renewed-${this.refreshes}-000000000000`;
                this.refreshToken = `rft.fake-refresh-token-renewed-${this.refreshes}-00000000000`;
            }

            return Response.json({
                access_token: this.accessToken,
                expires_in: 7200,
                refresh_token: this.refreshToken,
                refresh_expires_in: 15_552_000,
                scope: tiktok.scopes,
                open_id: "open-1",
                token_type: "Bearer",
            });
        }

        if (path.startsWith("/upload/")) {
            return this.tiktokPart(request, Number(path.slice(8)));
        }

        if (request.headers.get("authorization") !== `Bearer ${this.accessToken}`) {
            return this.refuse("access_token_invalid", 401);
        }

        if (path === "/v2/user/info/") {
            return this.ok({ user: { open_id: tiktok.openId, display_name: "Mixed One", username: tiktok.handle } });
        }

        if (path === "/v2/post/publish/creator_info/query/") {
            return this.ok({
                creator_username: tiktok.handle,
                creator_nickname: "Mixed One",
                privacy_level_options: ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "SELF_ONLY"],
                comment_disabled: false,
                duet_disabled: false,
                stitch_disabled: true,
                max_video_post_duration_sec: 300,
            });
        }

        if (path.endsWith("/video/init/")) {
            if (tiktok.initError) {
                return this.refuse(tiktok.initError, 403);
            }

            const body = SafeJSON.parse(await request.text(), { strict: true });
            tiktok.body = body;
            tiktok.size = body.source_info.video_size;
            tiktok.received = 0;
            tiktok.status = "PROCESSING_UPLOAD";
            tiktok.uploads++;
            const upload_url = `${this.base}/tt/upload/${tiktok.uploads}?upload_token=fake-upload-token`;
            return this.ok({ publish_id: `v_inbox_file~v2.${tiktok.uploads}`, upload_url });
        }

        if (path === "/v2/post/publish/status/fetch/") {
            // Written by hand: the real answer holds numbers that are too long for JavaScript.
            return new Response(
                `{"data":{"status":"${tiktok.status}","uploaded_bytes":${tiktok.received},"publicaly_available_post_id":[${tiktok.postIds}]},"error":{"code":"ok","message":"","log_id":"1"}}`
            );
        }

        return new Response("no such address", { status: 404 });
    }

    private async tiktokPart(request: Request, upload: number): Promise<Response> {
        const { tiktok } = this;
        const [, from, to] = /bytes (\d+)-(\d+)\//.exec(request.headers.get("content-range") ?? "") ?? [];
        const bytes = (await request.arrayBuffer()).byteLength;

        // Only the address that the last start gave takes bytes: an older or invented one is refused.
        if (upload !== tiktok.uploads || upload === tiktok.endedUpload) {
            return new Response(null, { status: 403 });
        }

        if (Number(from) !== tiktok.received) {
            return new Response(null, { status: 416 });
        }

        if (bytes !== Number(to) - Number(from) + 1) {
            return new Response(null, { status: 400 });
        }

        tiktok.parts.push(bytes);
        tiktok.received += bytes;
        const whole = tiktok.received === tiktok.size;

        if (whole) {
            tiktok.wholes++;
            tiktok.status = tiktok.afterWhole;
        }

        if (this.cutUploads > 0) {
            this.cutUploads--;
            return new Response(null, { status: 502 });
        }

        const range = `bytes 0-${tiktok.received}/${tiktok.size}`;
        return new Response(null, { status: whole ? 201 : 206, headers: { "Content-Range": range } });
    }

    private async instagramAnswer(request: Request, url: URL): Promise<Response> {
        const { instagram } = this;
        const path = url.pathname.slice(3);
        const given = request.headers.get("authorization") ?? "";

        if (path === "/oauth/access_token") {
            return Response.json({ access_token: instagram.token, token_type: "bearer" });
        }

        if (!given.endsWith(` ${instagram.token}`)) {
            const message = `Malformed access token ${given.split(" ")[1]}`;
            return Response.json({ error: { message, type: "OAuthException", code: 190 } }, { status: 401 });
        }

        if (path === "/me/assigned_instagram_accounts") {
            return Response.json({ data: instagram.listed ? [{ id: "178410001", username: "mixed.reels" }] : [] });
        }

        if (path === "/178410001") {
            return Response.json({ id: "178410001", username: "mixed.reels" });
        }

        if (path === "/178410001/content_publishing_limit") {
            return Response.json({ data: [{ quota_usage: instagram.used, config: { quota_total: 50 } }] });
        }

        if (path === "/178410001/media") {
            instagram.body = SafeJSON.parse(await request.text(), { strict: true });
            instagram.received = 0;
            instagram.status = "IN_PROGRESS";
            return Response.json({ id: "555", uri: `${this.base}/ig/rupload/555` });
        }

        if (path === "/rupload/555") {
            const size = Number(request.headers.get("file_size"));
            const bytes = (await request.arrayBuffer()).byteLength;

            if (Number(request.headers.get("offset")) !== instagram.received) {
                return Response.json({ debug_info: { retriable: false, type: "OffsetError" } }, { status: 400 });
            }

            if (instagram.cutAt > 0) {
                instagram.received = instagram.cutAt;
                instagram.cutAt = 0;
                return Response.json({ debug_info: { retriable: true, type: "PartialRequestError" } }, { status: 400 });
            }

            instagram.received += bytes;
            instagram.status = instagram.received === size ? "FINISHED" : "IN_PROGRESS";
            return Response.json({ success: true, message: "Upload successful." });
        }

        if (path === "/555") {
            const uploading_phase = { status: "in_progress", bytes_transferred: instagram.received };
            return Response.json({ id: "555", status_code: instagram.status, video_status: { uploading_phase } });
        }

        if (path === "/178410001/media_publish") {
            instagram.published++;
            instagram.status = instagram.saysFinished ? "FINISHED" : "PUBLISHED";
            return instagram.loseAnswer
                ? new Response("gateway", { status: 504 })
                : Response.json({ id: "17920238422030506" });
        }

        if (path === "/17920238422030506") {
            return Response.json({ permalink: "https://www.instagram.com/reel/FAKE/" });
        }

        return Response.json({ error: { message: "Unsupported get request", code: 100 } }, { status: 400 });
    }

    stop(): Promise<void> {
        return this.server?.stop(true) ?? Promise.resolve();
    }
}
