/**
 * The one list of addresses of a work server, with the zod schema of each body and answer. The server parses with
 * these schemas, and both clients (the web build, the remote door of a Mac) build their addresses from this list.
 * It imports zod only, so a browser bundle can load it.
 */
import type { CallerHost } from "@genesiscz/utils/agent/identity/types";
import { z } from "zod";
import type { Actor } from "../model/item";
import { ACCESS_LEVELS } from "../people/types";

export const WORK_API_PREFIX = "/api/work";
/** The version of this wire. A server answers it in `healthz`. */
export const WORK_API_VERSION = 1;

/**
 * Who deposits a secret, on the secret route: the claims of the call body as URI-encoded JSON, because the body there
 * is the secret alone. Absent: a person. A cookie request is its person at the web, whatever this says.
 */
export const WORK_CALLER_HEADER = "x-work-caller";

const callerHostSchema = z.object({
    app: z.literal("t3code"),
    threadId: z.string(),
    providerInstanceId: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    projectId: z.string().nullable().optional(),
    projectRoot: z.string().nullable().optional(),
    parentThreadId: z.string().nullable().optional(),
    relationshipToParent: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    parentTitle: z.string().nullable().optional(),
});

/** What a machine says about the session that calls. The entry decides the person; these are claims only. */
export const actorClaimsSchema = z.object({
    kind: z.enum(["agent", "owner"]),
    lineage: z.array(z.string()).optional(),
    harness: z.string(),
    sessionId: z.string().nullable(),
    sessionTitle: z.string().nullable(),
    model: z.string().nullable(),
    host: callerHostSchema.nullable(),
    subagentId: z.string().nullable(),
    branch: z.string().nullable(),
    commitSha: z.string().nullable(),
});
export type ActorClaims = z.infer<typeof actorClaimsSchema>;

/** One secret on its way into the vault of the machine that runs the store. A new kind is one member here. */
export const secretSlotSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("connector-api-token"),
        connector: z.string().min(1),
        project: z.string().min(1),
        baseUrl: z.string().min(1),
        use: z.boolean().optional(),
    }),
]);
export type SecretSlot = z.infer<typeof secretSlotSchema>;

/** The per-call options beside the params of a call. */
export const callExtrasSchema = z.object({
    request: z.string().optional(),
    dryRun: z.boolean().optional(),
    ownerSaid: z.string().optional(),
    override: z.string().optional(),
    project: z.string().optional(),
});
export type CallExtras = z.infer<typeof callExtrasSchema>;

export const callBodySchema = z.object({
    params: z.record(z.string(), z.unknown()).optional(),
    call: callExtrasSchema.optional(),
    caller: actorClaimsSchema.optional(),
});
export type CallBody = z.infer<typeof callBodySchema>;

/** How the join screen draws a provider: a form for a code, a button for a ceremony, a link for a redirect. */
export const IDENTITY_FACES = ["code", "ceremony", "redirect"] as const;

/**
 * Anyone may read it. A server of today answers `{ ok, seq }` only, so the other keys have the values of a loopback
 * dashboard by default.
 */
export const healthzSchema = z.object({
    ok: z.boolean(),
    seq: z.number().int(),
    api: z.literal(WORK_API_VERSION).default(WORK_API_VERSION),
    entry: z.enum(["loopback", "people"]).default("loopback"),
    identity: z.array(z.object({ id: z.string(), face: z.enum(IDENTITY_FACES) })).default([]),
});
export type Healthz = z.infer<typeof healthzSchema>;

export const codesAskSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("invite"), person: z.string().min(1) }),
    z.object({ kind: z.literal("device") }),
]);
export type CodesAsk = z.infer<typeof codesAskSchema>;
export const codesAnswerSchema = z.object({ code: z.string(), expiresTs: z.string() });

export const depositAnswerSchema = z.object({ slot: z.string(), saved: z.boolean() });

/** The signed-in person with their devices and their ways to sign in (`GET mine`). */
export const mineAnswerSchema = z.object({
    person: z.object({ id: z.string(), handle: z.string(), name: z.string() }),
    access: z.enum(ACCESS_LEVELS),
    devices: z.array(
        z.object({
            id: z.string(),
            name: z.string(),
            createdAt: z.string(),
            lastUsedAt: z.string().nullable(),
            current: z.boolean(),
        })
    ),
    links: z.array(
        z.object({
            provider: z.string(),
            subject: z.string(),
            label: z.string(),
            createdTs: z.string(),
            lastUsedTs: z.string().nullable(),
        })
    ),
});
export type Mine = z.infer<typeof mineAnswerSchema>;

/** What a removal of one of mine answers (`DELETE mine/<kind>/<id>`). */
export const removedAnswerSchema = z.object({ removed: z.boolean() });

/** The body of a refusal by the door itself (not by the store): `{ error, message }`. */
export const refusalSchema = z.object({ error: z.string().optional(), message: z.string().optional() });

const diagnosticSchema = z.object({
    code: z.string(),
    severity: z.enum(["error", "warning", "info"]),
    message: z.string(),
    field: z.string().optional(),
    data: z.unknown().optional(),
});

/** The envelope of every reply of the method table; the data stays unknown, the caller narrows it. */
export const replyEnvelopeSchema = z.looseObject({
    v: z.literal(1),
    verb: z.string(),
    ok: z.boolean(),
    diagnostics: z.array(diagnosticSchema),
    next: z.array(z.unknown()),
});

const enc = encodeURIComponent;

export const WORK_ROUTES = {
    healthz: { verb: "GET", path: `${WORK_API_PREFIX}/healthz`, answer: healthzSchema },
    call: {
        verb: "POST",
        path: (method: string) => `${WORK_API_PREFIX}/call/${enc(method)}`,
        body: callBodySchema,
        answer: replyEnvelopeSchema,
    },
    /** Query: the slot's fields without its kind; body: the secret as text/plain. */
    secret: {
        verb: "PUT",
        path: (kind: SecretSlot["kind"]) => `${WORK_API_PREFIX}/secret/${enc(kind)}`,
        answer: replyEnvelopeSchema,
    },
    events: { verb: "GET", path: `${WORK_API_PREFIX}/events` },
    attachment: {
        verb: "GET",
        path: (item: string, file: string) => `${WORK_API_PREFIX}/attachment/${enc(item)}/${enc(file)}`,
    },
    /** Query: `name`, the file name, and `request`, the id of the write; body: the file. */
    attach: { verb: "POST", path: (ref: string) => `${WORK_API_PREFIX}/attach/${enc(ref)}` },
    /** A step may have parts ("register/options"): each part is encoded on its own, so its slash stays a slash. */
    auth: {
        verb: "POST",
        path: (provider: string, step: string) =>
            `${WORK_API_PREFIX}/auth/${[provider, ...step.split("/")].map(enc).join("/")}`,
    },
    codes: { verb: "POST", path: `${WORK_API_PREFIX}/auth/codes`, body: codesAskSchema, answer: codesAnswerSchema },
    /** Leave: revokes this device and clears the cookie. */
    session: { verb: "DELETE", path: `${WORK_API_PREFIX}/auth/session` },
    /** My devices and links; DELETE `mine/<kind>/<id>` removes one. */
    mine: {
        verb: "GET",
        path: `${WORK_API_PREFIX}/auth/mine`,
        answer: mineAnswerSchema,
        remove: { verb: "DELETE", answer: removedAnswerSchema },
        item: (kind: string, id: string) => `${WORK_API_PREFIX}/auth/mine/${enc(kind)}/${enc(id)}`,
    },
} as const;

/** The query of the secret route: every field of the slot but its kind, as text. */
export function secretQueryOf(slot: SecretSlot): URLSearchParams {
    const query = new URLSearchParams();

    for (const [key, value] of Object.entries(slot)) {
        if (key !== "kind" && value !== undefined) {
            query.set(key, String(value));
        }
    }

    return query;
}

type ClaimKeys = "harness" | "sessionId" | "sessionTitle" | "model" | "host" | "subagentId" | "branch" | "commitSha";
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
/** Fails to compile when the claims of the wire and the fields of `Actor` drift apart. */
const claimsMatchActor: Same<Omit<ActorClaims, "kind" | "lineage">, Pick<Actor, ClaimKeys>> = true;
const hostMatches: Same<NonNullable<ActorClaims["host"]>, CallerHost> = true;
void claimsMatchActor;
void hostMatches;
