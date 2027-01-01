import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import {
    loginFault,
    PublisherError,
    type PublisherHttp,
    type PublisherRemedy,
    TokenRefusedError,
    withoutSecrets,
} from "../http";
import type { AppCredentials, Tokens } from "../types";

export interface TikTokEndpoints {
    authorize: string;
    api: string;
    isUploadUrl(url: URL): boolean;
}

export const TIKTOK_LIVE: TikTokEndpoints = {
    authorize: "https://www.tiktok.com/v2/auth/authorize/",
    api: "https://open.tiktokapis.com",
    isUploadUrl: (url) => url.protocol === "https:" && url.hostname.endsWith(".tiktokapis.com"),
};

/** https://developers.tiktok.com/doc/content-posting-api-reference-direct-post, "Error codes", read 2026-12-28. */
const ERRORS: Record<string, { text: string; remedy: PublisherRemedy }> = {
    scope_not_authorized: {
        text: "The login does not allow this kind of post. Sign in again and allow it.",
        remedy: "reconnect",
    },
    spam_risk_too_many_pending_share: {
        text: "Five drafts of the last 24 hours wait in the TikTok app. Post or discard them there first.",
        remedy: "stop",
    },
    spam_risk_too_many_posts: {
        text: "TikTok takes no more posts of this account through an app today. Try it tomorrow.",
        remedy: "stop",
    },
    spam_risk_user_banned_from_posting: { text: "TikTok does not let this account post.", remedy: "stop" },
    reached_active_user_cap: { text: "The TikTok app has used up its accounts for today.", remedy: "stop" },
    unaudited_client_can_only_post_to_private_accounts: {
        text: "The TikTok app has no audit, so a direct post needs a private account. Send a draft instead.",
        remedy: "stop",
    },
    privacy_level_option_mismatch: {
        text: "TikTok does not offer this account the chosen audience. Look at the post again and choose anew.",
        remedy: "stop",
    },
    rate_limit_exceeded: {
        text: "TikTok got too many calls in a minute. Wait a minute and run it again.",
        remedy: "resume",
    },
};

/** https://developers.tiktok.com/doc/content-posting-api-reference-get-video-status, "Fail reasons". */
export const FAIL_REASONS: Record<string, string> = {
    auth_removed: "the account took the permission away during the upload",
    duration_check_failed: "the length does not fit",
    file_format_check_failed: "the file format is not supported",
    frame_rate_check_failed: "the frame rate is not supported",
    internal: "TikTok had a fault, so a new try can work",
    picture_size_check_failed: "the picture size is not supported",
    spam_risk: "TikTok calls the post risky",
    spam_risk_text: "TikTok calls the caption risky",
    spam_risk_too_many_posts: "too many posts through apps in 24 hours",
    spam_risk_user_banned_from_posting: "the account may not post",
};

const envelope = z.object({
    data: z.unknown().optional(),
    error: z.object({ code: z.string(), message: z.string().optional(), log_id: z.string().optional() }),
});

function parse(text: string, what: string): unknown {
    try {
        return SafeJSON.parse(text, { strict: true });
    } catch (error) {
        throw new PublisherError(`${what}: TikTok sent no readable answer`, "resume", errorName(error));
    }
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");

/** The ids of posts have 19 digits, more than a JavaScript number holds. */
export function quoteLongIds(text: string): string {
    return text.replace(/("public[a-z]*_available_post_id"\s*:\s*)\[([^\]]*)\]/, (_, key: string, ids: string) => {
        return `${key}[${ids.replace(/(?<!["\d])\d+(?!["\d])/g, '"$&"')}]`;
    });
}

export async function callTikTok<S extends z.ZodType>({
    http,
    endpoints,
    path,
    what,
    token,
    body,
    schema,
    signal,
}: {
    http: PublisherHttp;
    endpoints: TikTokEndpoints;
    path: string;
    what: string;
    token: string;
    /** Absent: a GET. */
    body?: unknown;
    schema: S;
    signal: AbortSignal;
}): Promise<z.infer<S>> {
    const answer = await http({
        what,
        url: `${endpoints.api}${path}`,
        method: body === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
        body: body === undefined ? undefined : SafeJSON.stringify(body),
        signal,
    });

    if (answer.status >= 500) {
        throw new PublisherError(`${what}: TikTok has a fault now (${answer.status})`, "resume", String(answer.status));
    }

    const parsed = envelope.safeParse(parse(quoteLongIds(answer.text), what));

    if (!parsed.success) {
        throw new PublisherError(`${what}: TikTok answered in an unknown form (${answer.status})`, "stop", "shape");
    }

    // Some refusals come with status 200, so only this code counts.
    const { code, message, log_id: logId } = parsed.data.error;

    if (code === "access_token_invalid") {
        throw new TokenRefusedError("TikTok");
    }

    if (code !== "ok") {
        const known = ERRORS[code];
        const own = withoutSecrets(message ?? "");
        throw new PublisherError(
            known?.text ??
                `${what}: TikTok refused it (${code}${own ? `: ${own}` : ""}${logId ? `, log ${logId}` : ""})`,
            known?.remedy ?? "stop",
            code
        );
    }

    const data = schema.safeParse(parsed.data.data);

    if (!data.success) {
        throw new PublisherError(
            `${what}: TikTok's answer lacks ${data.error.issues[0]?.path.join(".")}`,
            "stop",
            "shape"
        );
    }

    return data.data;
}

const tokenSchema = z.object({
    access_token: z.string(),
    expires_in: z.number(),
    refresh_token: z.string(),
    refresh_expires_in: z.number(),
    scope: z.string(),
});
const oauthErrorSchema = z.object({ error: z.string().min(1), error_description: z.string().optional() });

export async function askTikTokToken({
    http,
    endpoints,
    app,
    grant,
    now,
    signal,
}: {
    http: PublisherHttp;
    endpoints: TikTokEndpoints;
    app: AppCredentials;
    grant: Record<string, string>;
    now: number;
    signal: AbortSignal;
}): Promise<{ tokens: Tokens; scopes: string[] }> {
    const what = "TikTok login";
    const answer = await http({
        what,
        url: `${endpoints.api}/v2/oauth/token/`,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Cache-Control": "no-cache" },
        body: new URLSearchParams({ client_key: app.clientKey, client_secret: app.clientSecret, ...grant }),
        signal,
    });

    if (answer.status >= 500) {
        throw new PublisherError(`${what}: TikTok has a fault now (${answer.status})`, "resume", String(answer.status));
    }

    const body = parse(answer.text, what);
    const refused = oauthErrorSchema.safeParse(body);

    if (refused.success) {
        const { error, error_description: why } = refused.data;
        throw loginFault("TikTok", error, why);
    }

    const parsed = tokenSchema.safeParse(body);

    if (!parsed.success) {
        throw new PublisherError(
            `${what}: the answer lacks ${parsed.error.issues[0]?.path.join(".")}`,
            "stop",
            "shape"
        );
    }

    const { access_token, expires_in, refresh_token, refresh_expires_in, scope } = parsed.data;
    return {
        tokens: {
            accessToken: access_token,
            refreshToken: refresh_token,
            expiresAt: now + expires_in * 1000,
            refreshExpiresAt: now + refresh_expires_in * 1000,
        },
        scopes: scope.split(",").map((item) => item.trim()),
    };
}
