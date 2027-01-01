import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import {
    loginFault,
    PublisherError,
    type PublisherHttp,
    type PublisherResponse,
    TokenRefusedError,
    withoutSecrets,
} from "../http";
import type { AppCredentials, Tokens } from "../types";

export interface XEndpoints {
    authorize: string;
    api: string;
}

export const X_LIVE: XEndpoints = { authorize: "https://x.com/i/oauth2/authorize", api: "https://api.x.com" };

/** https://docs.x.com/x-api/getting-started/pricing, read 2026-12-28. Per request, in US dollars. */
export const X_PRICES = { post: 0.015, postWithLink: 0.2, accountRead: 0.01 } as const;

const problemSchema = z.object({
    type: z.string().optional(),
    title: z.string().optional(),
    detail: z.string().optional(),
    errors: z.array(z.object({ message: z.string().optional() })).optional(),
});

function parseJson(text: string, what: string): unknown {
    try {
        return SafeJSON.parse(text, { strict: true });
    } catch (error) {
        logger.debug({ error, what }, "[clips] X sent an answer that is no JSON");
        // "shape": X may have done what was asked, so nobody may count it as refused.
        throw new PublisherError(`${what}: X sent no readable answer`, "resume", "shape");
    }
}

/** https://docs.x.com/x-api/fundamentals/response-codes-and-errors, read 2026-12-28. */
export function xFault(what: string, answer: PublisherResponse): PublisherError {
    const { status, text } = answer;

    if (status === 401) {
        return new TokenRefusedError("X");
    }

    if (status >= 500) {
        return new PublisherError(`${what}: X has a fault now (${status})`, "resume", String(status));
    }

    const parsed = problemSchema.safeParse(SafeJSON.parse(text || "{}", { strict: false }));
    const problem = parsed.success ? parsed.data : {};
    const detail = withoutSecrets(problem.detail ?? problem.errors?.[0]?.message ?? "");

    if (status === 402 || problem.type?.endsWith("/credits-depleted")) {
        return new PublisherError(
            "The X app has no credit left. Buy credits at https://console.x.com and run it again.",
            "stop",
            "credits"
        );
    }

    if (status === 429) {
        const reset = Number(answer.header("x-rate-limit-reset"));
        const until =
            Number.isFinite(reset) && reset > 0
                ? ` It opens again at ${new Date(reset * 1000).toLocaleTimeString("en-GB")}.`
                : "";
        const capped = problem.type?.endsWith("/usage-capped");
        return new PublisherError(
            capped ? "The X app has reached its monthly limit." : `X got too many calls.${until}`,
            capped ? "stop" : "resume",
            capped ? "usage-capped" : "rate-limit"
        );
    }

    if (/duplicate/i.test(detail)) {
        return new PublisherError("X refused it: this account posted the same text already.", "stop", "duplicate");
    }

    return new PublisherError(
        `${what}: X refused it (${status}${detail ? `: ${detail}` : ""})`,
        "stop",
        problem.title ?? String(status)
    );
}

export async function callX<S extends z.ZodType>({
    http,
    endpoints,
    path,
    method = "GET",
    body,
    headers,
    what,
    token,
    schema,
    signal,
    timeoutMs,
}: {
    http: PublisherHttp;
    endpoints: XEndpoints;
    path: string;
    method?: "GET" | "POST";
    body?: string | Blob;
    headers?: Record<string, string>;
    what: string;
    token: string;
    schema: S;
    signal: AbortSignal;
    timeoutMs?: number;
}): Promise<z.infer<S>> {
    const answer = await http({
        what,
        url: `${endpoints.api}${path}`,
        method,
        headers: { Authorization: `Bearer ${token}`, ...headers },
        body,
        signal,
        timeoutMs,
    });

    if (answer.status >= 300) {
        throw xFault(what, answer);
    }

    const data = schema.safeParse(parseJson(answer.text || "{}", what));

    if (!data.success) {
        throw new PublisherError(`${what}: X's answer lacks ${data.error.issues[0]?.path.join(".")}`, "stop", "shape");
    }

    return data.data;
}

const tokenSchema = z.object({
    access_token: z.string(),
    expires_in: z.number(),
    refresh_token: z.string().optional(),
    scope: z.string(),
});
const oauthErrorSchema = z.object({ error: z.string().min(1), error_description: z.string().optional() });

export async function askXToken({
    http,
    endpoints,
    app,
    grant,
    now,
    signal,
}: {
    http: PublisherHttp;
    endpoints: XEndpoints;
    app: AppCredentials;
    grant: Record<string, string>;
    now: number;
    signal: AbortSignal;
}): Promise<{ tokens: Tokens; scopes: string[] }> {
    const what = "X login";
    const answer = await http({
        what,
        url: `${endpoints.api}/2/oauth2/token`,
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: app.clientId, ...grant }),
        signal,
    });

    if (answer.status >= 500) {
        throw new PublisherError(`${what}: X has a fault now (${answer.status})`, "resume", String(answer.status));
    }

    const body = parseJson(answer.text, what);
    const refused = oauthErrorSchema.safeParse(body);

    if (refused.success) {
        const { error, error_description: why } = refused.data;
        throw loginFault("X", error, why);
    }

    const parsed = tokenSchema.safeParse(body);

    if (!parsed.success) {
        throw new PublisherError(
            `${what}: the answer lacks ${parsed.error.issues[0]?.path.join(".")}`,
            "stop",
            "shape"
        );
    }

    const { access_token, expires_in, refresh_token, scope } = parsed.data;
    return {
        // X gives a new refresh token each time and the old one stops.
        tokens: { accessToken: access_token, refreshToken: refresh_token, expiresAt: now + expires_in * 1000 },
        scopes: scope.split(" ").filter(Boolean),
    };
}
