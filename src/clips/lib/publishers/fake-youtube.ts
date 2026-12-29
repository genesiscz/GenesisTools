import { createHash } from "node:crypto";
import { SafeJSON } from "@genesiscz/utils/json";

/** YouTube as its documents describe it (read 2026-12-28), for tests. Nothing here is a real token. */
export class FakeYouTube {
    accessToken = "ya29.fake-access-token-000000000000000000000000";
    refreshToken = "1//fake-refresh-token-0000000000000000000000000";
    handle = "@mixed.clips";
    refreshes = 0;
    challenge = "";
    /** The next video is stored with this privacy, whatever was asked (an unapproved project). */
    keepsPrivate = false;
    scopes = "";
    /** A reason that the upload is refused with. */
    insertError = "";
    /** So many parts arrive half, and the connection answers 502. */
    cutUploads = 0;
    /** So many parts do not arrive at all. */
    lostUploads = 0;
    unreadableEnd = false;
    /** After this many parts the access token stops being accepted until it is renewed. */
    expiresAfterParts = -1;
    processing = "succeeded";
    sessions = 0;
    received = 0;
    size = 0;
    parts: number[] = [];
    body: { snippet: Record<string, unknown>; status: Record<string, unknown> } | null = null;
    videos = 0;
    pictures = 0;
    updates: unknown[] = [];
    query = "";

    constructor(private readonly base: () => string) {}

    private error(status: number, reason: string): Response {
        return Response.json({ error: { code: status, message: "fake", errors: [{ reason }] } }, { status });
    }

    private video() {
        const status = this.body?.status ?? {};
        return {
            id: "vid1",
            status: {
                uploadStatus: this.processing === "succeeded" ? "processed" : "uploaded",
                privacyStatus: this.keepsPrivate ? "private" : status.privacyStatus,
                ...(status.publishAt ? { publishAt: status.publishAt } : {}),
            },
            processingDetails: { processingStatus: this.processing },
        };
    }

    async answer(request: Request, url: URL, path: string): Promise<Response> {
        if (path === "/authorize") {
            this.challenge = url.searchParams.get("code_challenge") ?? "";
            this.scopes = url.searchParams.get("scope") ?? "";
            const back = new URL(url.searchParams.get("redirect_uri") ?? "");
            back.searchParams.set("code", "fake-code");
            back.searchParams.set("state", url.searchParams.get("state") ?? "");
            return Response.redirect(back.toString(), 302);
        }

        if (path === "/token") {
            const form = new URLSearchParams(await request.text());
            const hash = createHash("sha256")
                .update(form.get("code_verifier") ?? "")
                .digest("base64url");
            const first = form.get("grant_type") === "authorization_code" && hash === this.challenge;
            const again = form.get("grant_type") === "refresh_token" && form.get("refresh_token") === this.refreshToken;

            if (!first && !again) {
                return Response.json({ error: "invalid_grant", error_description: "fake" }, { status: 400 });
            }

            if (again) {
                this.refreshes++;
                this.accessToken = `ya29.fake-access-token-renewed-${this.refreshes}-000000000`;
            }

            return Response.json({
                access_token: this.accessToken,
                expires_in: 3599,
                scope: this.scopes,
                token_type: "Bearer",
                ...(first ? { refresh_token: this.refreshToken } : {}),
            });
        }

        if (request.headers.get("authorization") !== `Bearer ${this.accessToken}`) {
            return this.error(401, "authError");
        }

        if (path === "/v3/channels") {
            const snippet = { title: "Mixed Clips", customUrl: this.handle };
            return Response.json({ items: [{ id: "UC1", snippet, status: { longUploadsStatus: "eligible" } }] });
        }

        if (path === "/upload/videos") {
            if (this.insertError) {
                return this.error(403, this.insertError);
            }

            this.query = url.search;
            this.body = SafeJSON.parse(await request.text(), { strict: true });
            this.size = Number(request.headers.get("x-upload-content-length"));
            this.received = 0;
            this.sessions++;
            return new Response(null, {
                status: 200,
                headers: { Location: `${this.base()}/session/${this.sessions}` },
            });
        }

        if (path.startsWith("/session/")) {
            return this.part(request, Number(path.slice(9)));
        }

        if (path === "/upload/thumbnails/set") {
            this.pictures++;
            return Response.json({ items: [] });
        }

        if (path === "/v3/videos" && request.method === "GET") {
            return Response.json({ items: url.searchParams.get("id") === "vid1" ? [this.video()] : [] });
        }

        if (path === "/v3/videos" && request.method === "PUT") {
            const body = SafeJSON.parse(await request.text(), { strict: true });
            this.updates.push(body);

            if (this.body) {
                this.body.status = body.status;
                this.body.snippet = body.snippet ?? this.body.snippet;
            }

            return Response.json({ id: "vid1" });
        }

        return new Response("no such address", { status: 404 });
    }

    private async part(request: Request, session: number): Promise<Response> {
        const range = request.headers.get("content-range") ?? "";
        const bytes = (await request.arrayBuffer()).byteLength;
        const done = () => {
            const video = this.video();
            // The video exists, but the answer is a page and not JSON.
            return this.unreadableEnd
                ? new Response("<html>ok</html>", { status: 201 })
                : Response.json(video, { status: 201 });
        };

        if (session !== this.sessions) {
            return new Response(null, { status: 404 });
        }

        const standing = () =>
            new Response(null, {
                status: 308,
                headers: this.received > 0 ? { Range: `bytes=0-${this.received - 1}` } : {},
            });

        if (range.startsWith("bytes */")) {
            return this.received === this.size ? done() : standing();
        }

        const from = Number(/bytes (\d+)-/.exec(range)?.[1]);

        if (from !== this.received) {
            return standing();
        }

        if (this.lostUploads > 0) {
            this.lostUploads--;
            return new Response(null, { status: 502 });
        }

        if (this.cutUploads > 0) {
            this.cutUploads--;
            // Half of the part arrived before the connection went.
            this.received += Math.floor(bytes / 2);
            return new Response(null, { status: 502 });
        }

        this.parts.push(bytes);
        this.received += bytes;

        if (this.parts.length === this.expiresAfterParts) {
            this.accessToken = "ya29.a-token-that-only-a-refresh-gives-000000000";
            this.expiresAfterParts = -1;
        }

        if (this.received === this.size) {
            this.videos++;
            return done();
        }

        return standing();
    }
}
