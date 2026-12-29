import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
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

export interface YouTubeEndpoints {
    authorize: string;
    token: string;
    api: string;
    /** Where files go: the same host under /upload. */
    upload: string;
    isUploadUrl(url: URL): boolean;
}

export const YOUTUBE_LIVE: YouTubeEndpoints = {
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    api: "https://www.googleapis.com/youtube/v3",
    upload: "https://www.googleapis.com/upload/youtube/v3",
    isUploadUrl: (url) => url.protocol === "https:" && url.hostname.endsWith(".googleapis.com"),
};

/** https://developers.google.com/youtube/v3/docs/errors, read 2026-12-28. */
const ERRORS: Record<string, { text: string; remedy: PublisherRemedy }> = {
    quotaExceeded: {
        text: "The app has used up its YouTube quota for today. It starts again at midnight Pacific time (9 in the morning here). Run it again then.",
        remedy: "resume",
    },
    uploadLimitExceeded: {
        text: "This YouTube channel may upload no more videos today. Try it tomorrow.",
        remedy: "stop",
    },
    youtubeSignupRequired: {
        text: "This Google account has no YouTube channel. Make one on youtube.com, then connect again.",
        remedy: "stop",
    },
    rateLimitExceeded: { text: "YouTube got too many calls. Wait a minute and run it again.", remedy: "resume" },
    userRequestsExceedRateLimit: {
        text: "YouTube got too many calls. Wait a minute and run it again.",
        remedy: "resume",
    },
    insufficientPermissions: {
        text: "The login does not allow this. Sign in again and allow it.",
        remedy: "reconnect",
    },
    invalidPublishAt: { text: "YouTube does not take this publishing time. Choose another.", remedy: "stop" },
    invalidTitle: { text: "YouTube does not take this title.", remedy: "stop" },
    invalidDescription: { text: "YouTube does not take this description.", remedy: "stop" },
    invalidTags: { text: "YouTube does not take these tags.", remedy: "stop" },
    invalidCategoryId: { text: "YouTube does not take this category.", remedy: "stop" },
    forbiddenPrivacySetting: { text: "This account cannot choose that audience.", remedy: "stop" },
};

const errorSchema = z.object({
    error: z.object({
        code: z.number().optional(),
        message: z.string().optional(),
        errors: z.array(z.object({ reason: z.string() })).optional(),
    }),
});

function parseJson(text: string, what: string): unknown {
    try {
        return SafeJSON.parse(text, { strict: true });
    } catch (error) {
        logger.debug({ error, what }, "[clips] YouTube sent an answer that is no JSON");
        // "shape": YouTube may have done what was asked, so nobody may count it as refused.
        throw new PublisherError(`${what}: YouTube sent no readable answer`, "resume", "shape");
    }
}

/** Any answer of the API that is not a success. */
export function youtubeFault(what: string, status: number, text: string): PublisherError {
    if (status === 401) {
        return new TokenRefusedError("YouTube");
    }

    if (status >= 500) {
        return new PublisherError(`${what}: YouTube has a fault now (${status})`, "resume", String(status));
    }

    const parsed = errorSchema.safeParse(SafeJSON.parse(text || "{}", { strict: false }));
    const reason = parsed.success ? (parsed.data.error.errors?.[0]?.reason ?? null) : null;
    const known = reason ? ERRORS[reason] : undefined;

    if (known) {
        return new PublisherError(known.text, known.remedy, reason);
    }

    const own = parsed.success ? withoutSecrets(parsed.data.error.message ?? "") : "";
    return new PublisherError(
        `${what}: YouTube refused it (${reason ?? status}${own ? `: ${own}` : ""})`,
        "stop",
        reason ?? String(status)
    );
}

export function parseYouTube<S extends z.ZodType>(text: string, what: string, schema: S): z.infer<S> {
    const data = schema.safeParse(parseJson(text, what));

    if (!data.success) {
        const lacks = data.error.issues[0]?.path.join(".");
        throw new PublisherError(`${what}: YouTube's answer lacks ${lacks}`, "stop", "shape");
    }

    return data.data;
}

export async function callYouTube<S extends z.ZodType>({
    http,
    endpoints,
    path,
    method = "GET",
    query,
    body,
    what,
    token,
    schema,
    signal,
}: {
    http: PublisherHttp;
    endpoints: YouTubeEndpoints;
    path: string;
    method?: "GET" | "PUT" | "POST";
    query: Record<string, string>;
    body?: unknown;
    what: string;
    token: string;
    schema: S;
    signal: AbortSignal;
}): Promise<z.infer<S>> {
    const answer = await http({
        what,
        url: `${endpoints.api}${path}?${new URLSearchParams(query)}`,
        method,
        headers: {
            Authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json; charset=UTF-8" }),
        },
        body: body === undefined ? undefined : SafeJSON.stringify(body),
        signal,
    });

    if (answer.status >= 300) {
        throw youtubeFault(what, answer.status, answer.text);
    }

    return parseYouTube(answer.text, what, schema);
}

const tokenSchema = z.object({
    access_token: z.string(),
    expires_in: z.number(),
    refresh_token: z.string().optional(),
    scope: z.string().optional(),
});
const oauthErrorSchema = z.object({ error: z.string().min(1), error_description: z.string().optional() });

export async function askGoogleToken({
    http,
    endpoints,
    app,
    grant,
    now,
    signal,
}: {
    http: PublisherHttp;
    endpoints: YouTubeEndpoints;
    app: AppCredentials;
    grant: Record<string, string>;
    now: number;
    signal: AbortSignal;
}): Promise<{ tokens: Tokens; scopes: string[] }> {
    const what = "Google login";
    const answer = await http({
        what,
        url: endpoints.token,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...grant }),
        signal,
    });

    if (answer.status >= 500) {
        throw new PublisherError(`${what}: Google has a fault now (${answer.status})`, "resume", String(answer.status));
    }

    const body = parseJson(answer.text, what);
    const refused = oauthErrorSchema.safeParse(body);

    if (refused.success) {
        const { error, error_description: why } = refused.data;
        // Google ends the login of an app in "Testing" after seven days, so this comes each week until the app is published there.
        throw loginFault("YouTube", error, why);
    }

    const parsed = parseYouTube(answer.text, what, tokenSchema);
    return {
        tokens: {
            accessToken: parsed.access_token,
            refreshToken: parsed.refresh_token,
            expiresAt: now + parsed.expires_in * 1000,
        },
        scopes: (parsed.scope ?? "").split(" ").filter(Boolean),
    };
}
