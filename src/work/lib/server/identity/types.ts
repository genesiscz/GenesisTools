import { SafeJSON } from "@genesiscz/utils/json";
import type { AdmittedPerson, IdentityLink, PersonId } from "@genesiscz/utils/work/people/types";
import type { z } from "zod";

export const IDENTITY_PROVIDER_IDS = ["invite", "passkey"] as const;
export type IdentityProviderId = (typeof IDENTITY_PROVIDER_IDS)[number];

/** The config of each provider: `WorkServerConfig.identity.providers`. A new provider adds its own key here. */
export interface IdentityConfig {
    invite: { ttlMinutes: number };
    passkey: { enabled: boolean; rpName: string };
}

/** What a provider proved. person is set only when the proof itself names one (an invite code bound to a person). */
export interface Proven {
    provider: IdentityProviderId;
    subject: string;
    label: string;
    person?: PersonId;
    data?: unknown;
    fresh?: true;
}

export interface IdentityContext {
    session: AdmittedPerson | null;
    links: { find(subject: string): IdentityLink | null; ofPerson(person: PersonId): IdentityLink[] };
    publicUrl: string;
    /** The origins of web clients on other hosts (`clientOrigins` of the server config). Absent: none. */
    clientOrigins?: readonly string[];
    now(): number;
}

export interface IdentityFace {
    kind: "code" | "ceremony" | "redirect";
    label: string;
}

/**
 * Proves a subject and nothing more: a provider never reads or writes people and never makes a session.
 * The people entry maps a proof to a person (the link rule) and issues the device.
 */
export interface IdentityProvider {
    readonly id: IdentityProviderId;
    /** What the join screen draws. */
    readonly face: IdentityFace;
    /**
     * False when it cannot work on this server (a passkey on plain HTTP away from localhost): healthz leaves it out, so
     * the join screen draws no way that would only fail. Absent: it can always work.
     */
    available?(ctx: Pick<IdentityContext, "publicUrl" | "clientOrigins">): boolean;
    /** Its routes under /api/work/auth/<id>/. null: not mine. A finished proof is Proven; anything else is the Response to send. */
    handle(request: Request, url: URL, ctx: IdentityContext): Promise<Proven | Response | null>;
}

export const IDENTITY_AUTH_PREFIX = "/api/work/auth/";
const MAX_BODY_CHARS = 16_384;
const PERSON_ID = /^p_[a-z0-9]{8}$/;

export function isPersonId(value: string): value is PersonId {
    return PERSON_ID.test(value);
}

/** The step of a provider's route ("redeem", "login/verify"), or null when the path is not under the provider. */
export function stepOf(url: URL, provider: string): string | null {
    const prefix = `${IDENTITY_AUTH_PREFIX}${provider}/`;

    if (!url.pathname.startsWith(prefix)) {
        return null;
    }

    return url.pathname.slice(prefix.length);
}

export function authJson(status: number, body: unknown): Response {
    return new Response(SafeJSON.stringify(body, { strict: true }), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
}

export function authRefuse(status: number, error: string, message: string): Response {
    return authJson(status, { error, message });
}

/**
 * Reads a JSON body from a copy of the request, so the entry can still read the original (for `keep` and the
 * device name). A body that is too long, not JSON or not of the schema is a 400 Response.
 */
export async function readAuthBody<S extends z.ZodType>(request: Request, schema: S): Promise<z.infer<S> | Response> {
    if (request.method !== "POST") {
        return authRefuse(405, "METHOD_NOT_ALLOWED", "This route takes POST.");
    }

    const text = await request.clone().text();

    if (text.length > MAX_BODY_CHARS) {
        return authRefuse(413, "BODY_TOO_LARGE", "The body is too large.");
    }

    let raw: unknown;

    try {
        raw = text === "" ? {} : SafeJSON.parse(text, { strict: true });
    } catch (error) {
        return authRefuse(
            400,
            "BAD_JSON",
            `The body is not JSON: ${error instanceof Error ? error.message : "parse error"}`
        );
    }

    const parsed = schema.safeParse(raw);

    if (!parsed.success) {
        return authRefuse(400, "BAD_BODY", parsed.error.issues.map((issue) => issue.message).join("; "));
    }

    return parsed.data;
}
