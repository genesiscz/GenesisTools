import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { PublisherError, type PublisherHttp, type PublisherRemedy, TokenRefusedError, withoutSecrets } from "../http";

export interface InstagramEndpoints {
    dialog: string;
    graph: string;
    isUploadUrl(url: URL): boolean;
}

export const INSTAGRAM_LIVE: InstagramEndpoints = {
    dialog: "https://www.facebook.com/dialog/oauth",
    graph: "https://graph.facebook.com/v27.0",
    isUploadUrl: (url) => url.protocol === "https:" && url.hostname === "rupload.facebook.com",
};

/** By `error_subcode`: https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/error-codes, read 2026-12-28. */
const BY_SUBCODE: Record<number, { text: string; remedy: PublisherRemedy }> = {
    2207026: { text: "Instagram does not take this video format.", remedy: "stop" },
    2207027: { text: "Instagram still prepares the reel. Run it again in a few minutes.", remedy: "resume" },
    2207042: { text: "Instagram takes no more posts of this account through an app today.", remedy: "stop" },
    2207050: {
        text: "The Instagram account is restricted. Open the Instagram app and do what it asks.",
        remedy: "stop",
    },
    2207051: { text: "Instagram calls the post suspicious and refused it.", remedy: "stop" },
};
/** Too many calls: of the app, of the person, of the account. */
const RATE_CODES = [4, 17, 32, 613];
const PERMISSION_CODES = [10, 200];

const errorSchema = z.object({
    error: z.object({ message: z.string().default(""), code: z.number(), error_subcode: z.number().optional() }),
});

export interface GraphCall<S extends z.ZodType> {
    http: PublisherHttp;
    endpoints: InstagramEndpoints;
    path: string;
    what: string;
    token: string | null;
    query?: Record<string, string>;
    /** Present: a POST. */
    body?: unknown;
    schema: S;
    signal: AbortSignal;
}

export function refusal(what: string, status: number, body: unknown): PublisherError {
    const parsed = errorSchema.safeParse(body);

    if (!parsed.success) {
        return new PublisherError(
            `${what}: Instagram answered with ${status}`,
            status >= 500 ? "resume" : "stop",
            String(status)
        );
    }

    const { code, error_subcode: subcode, message } = parsed.data.error;
    const known = subcode === undefined ? undefined : BY_SUBCODE[subcode];

    // The text of 190 can repeat the token.
    if (code === 190) {
        return new TokenRefusedError("Instagram");
    }

    if (known) {
        return new PublisherError(known.text, known.remedy, String(subcode));
    }

    if (RATE_CODES.includes(code)) {
        return new PublisherError("Instagram got too many calls. Run it again in an hour.", "resume", String(code));
    }

    if (PERMISSION_CODES.includes(code)) {
        return new PublisherError(
            `${what}: the token lacks a permission, or the account is not professional (${withoutSecrets(message)})`,
            "reconnect",
            String(code)
        );
    }

    return new PublisherError(
        `${what}: ${withoutSecrets(message) || "Instagram refused it"} (code ${code}${subcode ? `, ${subcode}` : ""})`,
        status >= 500 ? "resume" : "stop",
        String(subcode ?? code)
    );
}

export function readJson(text: string): unknown {
    try {
        return SafeJSON.parse(text, { strict: true });
    } catch {
        // No JSON is an answer of its own kind: `refusal` then names the status.
        return null;
    }
}

export async function callGraph<S extends z.ZodType>(call: GraphCall<S>): Promise<z.infer<S>> {
    const { http, endpoints, path, what, token, query, body, schema, signal } = call;
    const search = query ? `?${new URLSearchParams(query)}` : "";
    const answer = await http({
        what,
        url: `${endpoints.graph}${path}${search}`,
        method: body === undefined ? "GET" : "POST",
        headers: {
            // In the header and never in the address, which ends up in logs.
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : SafeJSON.stringify(body),
        signal,
    });
    const json = readJson(answer.text);

    if (answer.status >= 400 || errorSchema.safeParse(json).success) {
        throw refusal(what, answer.status, json);
    }

    const parsed = schema.safeParse(json);

    if (!parsed.success) {
        throw new PublisherError(
            `${what}: Instagram's answer lacks ${parsed.error.issues[0]?.path.join(".") || "its content"}`,
            "stop",
            "shape"
        );
    }

    return parsed.data;
}
