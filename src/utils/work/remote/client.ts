/**
 * The one fetch client of a work server, for the web build and for the remote door of a Mac. Addresses come from
 * `WORK_ROUTES` only. It imports fetch and zod only (and type-only imports), so a browser bundle can load it.
 */
import { SafeJSON } from "@genesiscz/utils/json";
import type { Diagnostic, Reply } from "@genesiscz/utils/output/reply";
import type { z } from "zod";
import {
    type ActorClaims,
    type CallExtras,
    type CodesAsk,
    codesAnswerSchema,
    depositAnswerSchema,
    type Healthz,
    healthzSchema,
    type Mine,
    mineAnswerSchema,
    refusalSchema,
    removedAnswerSchema,
    replyEnvelopeSchema,
    type SecretSlot,
    secretQueryOf,
    WORK_CALLER_HEADER,
    WORK_ROUTES,
} from "./routes";

/** A call that the store refused (`diagnostics` from its reply) or that the door refused (`status`). */
export class WorkCallError extends Error {
    readonly method: string;
    readonly diagnostics: Diagnostic[];
    readonly status?: number;

    constructor(method: string, diagnostics: Diagnostic[], status?: number) {
        super(diagnostics.map((d) => d.message).join(" ") || `work ${method} failed`);
        this.name = "WorkCallError";
        this.method = method;
        this.diagnostics = diagnostics;
        this.status = status;
    }
}

/** What a call that never reached the server was: a write, a dry-run check or a read. */
export type OfflineKind = "write" | "check" | "read";

/** Why a call never reached the server, as a sentence of its own: a line that already says what stayed puts it after. */
export const OFFLINE_REASON = "The dashboard server cannot be reached.";

const OFFLINE_WORDS: Record<OfflineKind, string> = {
    // What happens to the typed words is the caller's to say (failureWords): a drag or a button typed nothing (Y-04).
    write: "Not saved: the dashboard server cannot be reached.",
    check: "Not checked: the dashboard server cannot be reached, so the store could not check this yet.",
    // Only the screen knows whether it keeps an earlier read, so a read's own words never claim it (Y-01, ReadError).
    read: "Not read: the dashboard server cannot be reached.",
};

/**
 * The request never reached the dashboard server (no network, the server stopped). A read says "Not read" and a
 * write "Not saved" (W-05): a write carries a request id (writeWork gives each one), a check is a dry run.
 */
export class WorkOfflineError extends Error {
    readonly method: string;
    readonly kind: OfflineKind;
    /** The cause alone, without what was lost: "The dashboard server cannot be reached." */
    readonly reason = OFFLINE_REASON;

    constructor(method: string, kind: OfflineKind, cause: unknown) {
        super(OFFLINE_WORDS[kind], { cause });
        this.name = "WorkOfflineError";
        this.method = method;
        this.kind = kind;
    }
}

/** The code of a 401: the caller has no live device or session at this server. */
export const NOT_SIGNED_IN = "NOT_SIGNED_IN";

/** True for the error of a call that has no live device or session at this server: the person must sign in again. */
export function isNotSignedIn(error: unknown): boolean {
    return error instanceof WorkCallError && error.diagnostics.some((diagnostic) => diagnostic.code === NOT_SIGNED_IN);
}

/** The header that marks a write of a page; a form post of another page cannot set it. */
export const WORK_SURFACE_HEADER = "x-work-surface";

/** How a request proves its sender: the browser's cookie, a machine's bearer token, or nothing (the loopback). */
export type ClientAuth = { kind: "cookie" } | { kind: "bearer"; token: () => Promise<string> } | { kind: "none" };

export interface WorkServerClient {
    readonly base: string;
    call(method: string, params: unknown, extra?: { call?: CallExtras; caller?: ActorClaims }): Promise<Reply<unknown>>;
    deposit(
        slot: SecretSlot,
        secret: string,
        extra?: { caller?: ActorClaims }
    ): Promise<Reply<{ slot: SecretSlot["kind"]; saved: boolean }>>;
    healthz(): Promise<Healthz>;
    auth<T>(provider: string, step: string, body: unknown): Promise<T>;
    codes(ask: CodesAsk): Promise<{ code: string; expiresTs: string }>;
    leave(): Promise<void>;
    /** The signed-in person with their devices and links. Not signed in: a WorkCallError with NOT_SIGNED_IN. */
    mine(): Promise<Mine>;
    /** Removes one of mine: a device (`kind` "device") or a way to sign in (`kind` a provider id). */
    removeMine(kind: string, id: string): Promise<{ removed: boolean }>;
    eventsUrl(): string;
    attachmentUrl(item: string, file: string): string;
}

/** A request that gets no answer in this time counts as no answer. */
const DEADLINE_MS = 30_000;

interface Ask {
    /** The name an error carries: a method, or the route. */
    name: string;
    kind: OfflineKind;
    verb: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
    /** A write with a request id: one more attempt with the same body when the first gets no answer. */
    retry?: boolean;
}

export function workServerClient(options: { base: string; auth: ClientAuth; fetch?: typeof fetch }): WorkServerClient {
    const base = options.base.replace(/\/+$/, "");
    const fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    const auth = options.auth;

    async function headersOf(extra: Record<string, string> | undefined): Promise<Record<string, string>> {
        const headers: Record<string, string> = { ...extra };

        if (auth.kind === "bearer") {
            headers.authorization = `Bearer ${await auth.token()}`;
        } else {
            // A page's write: a cookie or the loopback needs it, a bearer token does not.
            headers[WORK_SURFACE_HEADER] = "web";
        }

        return headers;
    }

    /**
     * One bounded attempt, its body included: fetch hands over the response before the body is read, so a connection
     * that breaks after the headers counts as no answer, as one that breaks before them does.
     */
    async function attempt(ask: Ask, headers: Record<string, string>): Promise<{ response: Response; text: string }> {
        const response = await fetchFn(`${base}${ask.path}`, {
            method: ask.verb,
            headers,
            body: ask.body,
            credentials: auth.kind === "cookie" ? "include" : "same-origin",
            signal: AbortSignal.timeout(DEADLINE_MS),
        });
        return { response, text: await response.text() };
    }

    /** The body text of a 2xx answer. A refusal throws a WorkCallError, no answer a WorkOfflineError. */
    async function send(ask: Ask): Promise<string> {
        const headers = await headersOf(ask.headers);
        let answer: { response: Response; text: string };

        try {
            answer = await attempt(ask, headers);
        } catch (first) {
            if (ask.retry !== true) {
                throw new WorkOfflineError(ask.name, ask.kind, first);
            }

            try {
                answer = await attempt(ask, headers);
            } catch (second) {
                throw new WorkOfflineError(ask.name, ask.kind, second);
            }
        }

        if (!answer.response.ok) {
            throw refusalOf(ask.name, answer.response.status, answer.text);
        }

        return answer.text;
    }

    function parsed(name: string, text: string): unknown {
        try {
            return SafeJSON.parse(text, { strict: true });
        } catch (error) {
            console.debug("[work] an answer that is not JSON", error);
            throw new WorkCallError(name, [
                { code: "not-json", severity: "error", message: "The server answered something that is not JSON." },
            ]);
        }
    }

    /** The answer parsed by its schema of `WORK_ROUTES`; another shape is a WorkCallError. */
    function shaped<T>(name: string, text: string, schema: z.ZodType<T>): T {
        const answer = schema.safeParse(parsed(name, text));

        if (!answer.success) {
            throw new WorkCallError(name, [
                { code: "not-a-reply", severity: "error", message: "The server answered another shape." },
            ]);
        }

        return answer.data;
    }

    function reply(name: string, text: string): Reply<unknown> {
        const value = parsed(name, text);

        if (!isReply(value)) {
            throw new WorkCallError(name, [
                {
                    code: "not-a-reply",
                    severity: "error",
                    message: "The server answered something that is not a reply.",
                },
            ]);
        }

        return value;
    }

    return {
        base,

        async call(method, params, extra = {}) {
            const call = extra.call;
            const body = SafeJSON.stringify(
                {
                    params,
                    ...(call !== undefined ? { call } : {}),
                    ...(extra.caller !== undefined ? { caller: extra.caller } : {}),
                },
                { strict: true }
            );
            const kind: OfflineKind = call?.dryRun === true ? "check" : call?.request !== undefined ? "write" : "read";
            const text = await send({
                name: method,
                kind,
                verb: WORK_ROUTES.call.verb,
                path: WORK_ROUTES.call.path(method),
                headers: { "content-type": "application/json" },
                body,
                retry: kind === "write",
            });
            return reply(method, text);
        },

        async deposit(slot, secret, extra = {}) {
            const name = `secret:${slot.kind}`;
            const text = await send({
                name,
                kind: "write",
                verb: WORK_ROUTES.secret.verb,
                path: `${WORK_ROUTES.secret.path(slot.kind)}?${secretQueryOf(slot).toString()}`,
                headers: {
                    "content-type": "text/plain; charset=utf-8",
                    ...(extra.caller !== undefined
                        ? {
                              [WORK_CALLER_HEADER]: encodeURIComponent(
                                  SafeJSON.stringify(extra.caller, { strict: true })
                              ),
                          }
                        : {}),
                },
                body: secret,
            });
            const answer = reply(name, text);

            if (!answer.ok) {
                return answer;
            }

            const data = depositAnswerSchema.safeParse(answer.data);

            if (!data.success) {
                throw new WorkCallError(name, [
                    {
                        code: "not-a-reply",
                        severity: "error",
                        message: "The server answered a deposit of another shape.",
                    },
                ]);
            }

            return { ...answer, data: { slot: slot.kind, saved: data.data.saved } };
        },

        async healthz() {
            const text = await send({
                name: "healthz",
                kind: "read",
                verb: WORK_ROUTES.healthz.verb,
                path: WORK_ROUTES.healthz.path,
            });
            const health = healthzSchema.safeParse(parsed("healthz", text));

            if (!health.success) {
                throw new WorkCallError("healthz", [
                    { code: "not-a-reply", severity: "error", message: "The server's healthz has another shape." },
                ]);
            }

            return health.data;
        },

        async auth<T>(provider: string, step: string, body: unknown): Promise<T> {
            const name = `auth:${provider}/${step}`;
            const text = await send({
                name,
                kind: "write",
                verb: WORK_ROUTES.auth.verb,
                path: WORK_ROUTES.auth.path(provider, step),
                headers: { "content-type": "application/json" },
                body: SafeJSON.stringify(body ?? {}, { strict: true }),
            });
            return SafeJSON.parse(text.trim().length > 0 ? text : "null", { strict: true });
        },

        async codes(ask) {
            const text = await send({
                name: "codes",
                kind: "write",
                verb: WORK_ROUTES.codes.verb,
                path: WORK_ROUTES.codes.path,
                headers: { "content-type": "application/json" },
                body: SafeJSON.stringify(ask, { strict: true }),
            });
            const answer = codesAnswerSchema.safeParse(parsed("codes", text));

            if (!answer.success) {
                throw new WorkCallError("codes", [
                    { code: "not-a-reply", severity: "error", message: "The server answered a code of another shape." },
                ]);
            }

            return answer.data;
        },

        async leave() {
            await send({
                name: "leave",
                kind: "write",
                verb: WORK_ROUTES.session.verb,
                path: WORK_ROUTES.session.path,
            });
        },

        async mine() {
            const text = await send({
                name: "mine",
                kind: "read",
                verb: WORK_ROUTES.mine.verb,
                path: WORK_ROUTES.mine.path,
            });
            return shaped("mine", text, mineAnswerSchema);
        },

        async removeMine(kind, id) {
            const text = await send({
                name: "mine:remove",
                kind: "write",
                verb: WORK_ROUTES.mine.remove.verb,
                path: WORK_ROUTES.mine.item(kind, id),
            });
            return shaped("mine:remove", text, removedAnswerSchema);
        },

        eventsUrl() {
            return `${base}${WORK_ROUTES.events.path}`;
        },

        attachmentUrl(item, file) {
            return `${base}${WORK_ROUTES.attachment.path(item, file)}`;
        },
    };
}

/** True when the value has the envelope of a reply of the method table. */
export function isReply(value: unknown): value is Reply<unknown> {
    return replyEnvelopeSchema.safeParse(value).success;
}

/** The error of a non-2xx answer: a 401 is NOT_SIGNED_IN, else the door's own code, else "http". */
function refusalOf(name: string, status: number, text: string): WorkCallError {
    let refusal: { error?: string; message?: string } = {};

    try {
        const body = refusalSchema.safeParse(SafeJSON.parse(text, { strict: true }));
        refusal = body.success ? body.data : {};
    } catch (error) {
        console.debug("[work] a refusal that is not JSON", error);
    }

    const code = status === 401 ? NOT_SIGNED_IN : (refusal.error ?? "http");
    const message = refusal.message ?? (status === 401 ? "Not signed in to this work server." : `HTTP ${status}`);
    return new WorkCallError(name, [{ code, severity: "error", message }], status);
}
