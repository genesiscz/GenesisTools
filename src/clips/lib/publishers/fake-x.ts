import { createHash } from "node:crypto";
import { SafeJSON } from "@genesiscz/utils/json";

/** X's API v2 as its documents describe it (read 2026-12-28), for tests. Nothing here is a real token. */
export class FakeX {
    accessToken = "fake-x-access-token-0000000000000000000000000";
    refreshToken = "fake-x-refresh-token-000000000000000000000000";
    handle = "mixed_x";
    premium = false;
    refreshes = 0;
    challenge = "";
    scopes = "";
    /** So many parts arrive, but the answer is a 502. */
    cutUploads = 0;
    expiresAfterParts = -1;
    /** The answer of the next post: "", "lost", "unreadable", "duplicate", "credits" or "forbidden". */
    postFault = "";
    /** STATUS says it still works so many times. */
    pending = 0;
    failsProcessing = false;
    segments = new Map<number, number>();
    size = 0;
    uploads = 0;
    posts: Array<{ id: string; body: Record<string, unknown>; key: string | null }> = [];
    lastForm: string[] = [];

    private problem(status: number, detail: string, type = "about:blank"): Response {
        return Response.json({ title: "Forbidden", type, detail, status }, { status });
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

        if (path === "/2/oauth2/token") {
            const form = new URLSearchParams(await request.text());
            const hash = createHash("sha256")
                .update(form.get("code_verifier") ?? "")
                .digest("base64url");
            const first = form.get("grant_type") === "authorization_code" && hash === this.challenge;
            const again = form.get("grant_type") === "refresh_token" && form.get("refresh_token") === this.refreshToken;

            if (!first && !again) {
                return Response.json({ error: "invalid_request", error_description: "fake" }, { status: 400 });
            }

            if (again) {
                this.refreshes++;
                this.accessToken = `fake-x-access-token-renewed-${this.refreshes}-00000000`;
                this.refreshToken = `fake-x-refresh-token-renewed-${this.refreshes}-0000000`;
            }

            return Response.json({
                access_token: this.accessToken,
                expires_in: 7200,
                refresh_token: this.refreshToken,
                scope: this.scopes,
                token_type: "bearer",
            });
        }

        if (request.headers.get("authorization") !== `Bearer ${this.accessToken}`) {
            return this.problem(401, "Unauthorized");
        }

        if (path === "/2/users/me") {
            const data = { id: "900", username: this.handle, name: "Mixed X" };
            return Response.json({
                data: { ...data, verified: false, subscription_type: this.premium ? "Premium" : "None" },
            });
        }

        if (path === "/2/media/upload/initialize") {
            const body = SafeJSON.parse(await request.text(), { strict: true });
            this.size = body.total_bytes;
            this.segments = new Map();
            this.uploads++;
            const id = String(7000 + this.uploads);
            return Response.json({ data: { id, media_key: `13_${id}`, expires_after_secs: 86_400 } });
        }

        if (path.endsWith("/append")) {
            const form = await request.formData();
            const index = Number(form.get("segment_index"));
            const media = form.get("media");
            const bytes = media instanceof Blob ? media.size : -1;
            this.lastForm.push(`${index}:${bytes}`);

            if (!path.includes(`/${7000 + this.uploads}/`)) {
                return this.problem(404, "media not found");
            }

            this.segments.set(index, bytes);

            if (this.cutUploads > 0) {
                this.cutUploads--;
                return new Response("gateway", { status: 502 });
            }

            if (this.segments.size === this.expiresAfterParts) {
                this.accessToken = "fake-x-a-token-that-only-a-refresh-gives-00000";
                this.expiresAfterParts = -1;
            }

            return Response.json({ data: { expires_at: 0 } });
        }

        if (path.endsWith("/finalize")) {
            const got = [...this.segments.values()].reduce((sum, size) => sum + size, 0);

            if (got !== this.size) {
                return this.problem(400, `The media is ${got} bytes of ${this.size}`);
            }

            return Response.json({ data: { processing_info: { state: "pending", check_after_secs: 1 } } });
        }

        if (path === "/2/media/upload") {
            const state = this.failsProcessing ? "failed" : this.pending > 0 ? "in_progress" : "succeeded";
            this.pending--;
            return Response.json({ data: { processing_info: { state, check_after_secs: 2, progress_percent: 50 } } });
        }

        if (path === "/2/tweets") {
            return this.post(request);
        }

        if (path === "/2/users/900/tweets") {
            const data = this.posts.map(({ id, body }) => ({
                id,
                attachments: { media_keys: (body.media as { media_ids: string[] }).media_ids.map((m) => `13_${m}`) },
            }));
            return Response.json({ data });
        }

        return this.problem(404, "no such address");
    }

    private async post(request: Request): Promise<Response> {
        const body = SafeJSON.parse(await request.text(), { strict: true });
        const fault = this.postFault;

        if (fault === "duplicate") {
            return this.problem(403, "You are not allowed to create a Tweet with duplicate content.");
        }

        if (fault === "credits") {
            return this.problem(402, "Credits depleted", "https://api.x.com/2/problems/credits-depleted");
        }

        if (fault === "forbidden") {
            return this.problem(403, "This user is not allowed to post a video longer than 20 minutes.");
        }

        const id = String(1_000_000_000_000_000_000n + BigInt(this.posts.length));
        this.posts.push({ id, body, key: request.headers.get("idempotency-key") });

        // The post exists, but the answer is a page and not JSON.
        if (fault === "unreadable") {
            return new Response("<html>ok</html>", { status: 201 });
        }

        // The post exists, but the answer never arrives.
        return fault === "lost"
            ? new Response("gateway", { status: 504 })
            : Response.json({ data: { id, text: body.text } }, { status: 201 });
    }
}
