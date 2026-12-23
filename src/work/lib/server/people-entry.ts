/**
 * The entry of a hosted store: a request proves a person by a device token, as a bearer token from a machine or as the
 * cookie `work_device` from a browser. The link rule (which person a proof of an identity provider names) lives here
 * and nowhere else; a provider proves a subject and nothing more.
 */
import type { Database } from "bun:sqlite";
import { decodedSegment } from "@app/work/ui/lib/search";
import { bearerToken } from "@genesiscz/utils/device-pairing/client";
import type { DeviceStore } from "@genesiscz/utils/device-pairing/device-store";
import { PairRateLimit } from "@genesiscz/utils/device-pairing/rate-limit";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { ActorClaims } from "@genesiscz/utils/work/door";
import { admittedOf, dropLink, findLink, linksOf, saveLink, touchLink } from "@genesiscz/utils/work/people/store";
import { type AdmittedPerson, accessAtLeast, type PersonId } from "@genesiscz/utils/work/people/types";
import { codesAskSchema } from "@genesiscz/utils/work/remote/routes";
import { z } from "zod";
import { type Entry, hasSurfaceHeader, surfaceRefusal } from "./entry";
import type { InviteProvider } from "./identity/invite";
import {
    authJson,
    authRefuse,
    heldRequest,
    IDENTITY_AUTH_PREFIX,
    type IdentityContext,
    type IdentityProvider,
    isPersonId,
    type Proven,
    readAuthBody,
} from "./identity/types";

const log = logger.child({ component: "work:entry" });

export const DEVICE_COOKIE = "work_device";
/** About 400 days, the longest a browser keeps a cookie; the device itself lives until it is revoked. */
const COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;
/**
 * Code tries in the window for all requests without a known address together. A code has 31^8 values, so this many
 * guesses find none, and a team that shares one address still has room for its typos.
 */
export const UNKNOWN_ADDRESS_CODE_TRIES = 30;
const LOOPBACK_HOST = /^(?:localhost|\[::1\]|127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

/**
 * The attributes of the device cookie. It is Secure, except for a server whose public address is plain http on a
 * loopback host: Chrome (89+) and Firefox (75+) keep a Secure cookie from http://localhost, but Safari drops it, so
 * the cookie would never come back. Plain http to any other host keeps Secure, which no browser stores: such a
 * server signs browsers in only behind https.
 */
export function deviceCookieAttributes(publicUrl: string): string {
    const url = new URL(publicUrl);
    const secure = url.protocol !== "http:" || !LOOPBACK_HOST.test(url.hostname);
    return `Path=/api/work; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Lax`;
}

/** A browser is always its person at the surface "web", whatever its body says. */
const WEB_CLAIMS: ActorClaims = {
    kind: "owner",
    harness: "web",
    sessionId: null,
    sessionTitle: null,
    model: null,
    host: null,
    subagentId: null,
    branch: null,
    commitSha: null,
};

/** A machine that sends no claims (a deposit, a code) speaks as its person at the harness "remote". */
const MACHINE_CLAIMS: ActorClaims = { ...WEB_CLAIMS, harness: "remote" };

/** The fields of a proof's own body that the entry reads: how the session is kept, and the device's name. */
const keepSchema = z.object({
    keep: z.enum(["cookie", "token"]).catch("cookie").default("cookie"),
    deviceName: z.string().trim().min(1).max(80).optional().catch(undefined),
});

export interface PeopleEntryOptions {
    /** The store's database; the entry never closes it. */
    db(): Database;
    devices: DeviceStore;
    providers: readonly IdentityProvider[];
    /** The origins of web clients on other hosts of the same site; they get CORS answers with credentials. */
    clientOrigins: readonly string[];
    publicUrl: string;
    /** Behind a proxy that sets X-Forwarded-For: the first address of it limits the tries of a code. */
    trustProxy: boolean;
}

interface Credential {
    via: "cookie" | "bearer";
    admitted: AdmittedPerson;
}

function isInvite(provider: IdentityProvider): provider is InviteProvider {
    return provider.id === "invite" && "codeFor" in provider;
}

function cookieOf(request: Request): string | null {
    const header = request.headers.get("cookie");

    if (header === null) {
        return null;
    }

    for (const part of header.split(";")) {
        const at = part.indexOf("=");

        if (at > 0 && part.slice(0, at).trim() === DEVICE_COOKIE) {
            const value = part.slice(at + 1).trim();
            return value.length > 0 ? value : null;
        }
    }

    return null;
}

/** The entry's fields of a held proof's body; a body that is not JSON keeps a cookie and names no device. */
async function keepOf(request: Request): Promise<z.infer<typeof keepSchema>> {
    let raw: unknown = {};

    try {
        const text = await request.text();
        raw = text.length > 0 ? SafeJSON.parse(text, { strict: true }) : {};
    } catch (error) {
        log.debug({ err: error }, "work entry: a proof's body is not JSON; the session is a cookie");
    }

    const read = keepSchema.safeParse(raw);
    return read.success ? read.data : { keep: "cookie" };
}

export function peopleEntry(options: PeopleEntryOptions): Entry {
    const { devices, providers } = options;
    const listed = new Set([new URL(options.publicUrl).origin, ...options.clientOrigins]);
    const clients = new Set(options.clientOrigins);
    const codeTries = new PairRateLimit();
    const unknownCodeTries = new PairRateLimit({ attempts: UNKNOWN_ADDRESS_CODE_TRIES });
    const invite = providers.find(isInvite) ?? null;
    const cookieAttributes = deviceCookieAttributes(options.publicUrl);

    function withCookie(response: Response, value: string | null): Response {
        response.headers.append(
            "Set-Cookie",
            value === null
                ? `${DEVICE_COOKIE}=; ${cookieAttributes}; Max-Age=0`
                : `${DEVICE_COOKIE}=${value}; ${cookieAttributes}; Max-Age=${COOKIE_MAX_AGE_S}`
        );
        return response;
    }

    function notSignedIn(clearCookie: boolean): Response {
        const response = authRefuse(401, "NOT_SIGNED_IN", "Not signed in to this work server.");
        return clearCookie ? withCookie(response, null) : response;
    }

    function codeTryAllowed(address: string | undefined): boolean {
        return address === undefined ? unknownCodeTries.allow(undefined) : codeTries.allow(address);
    }

    function addressOf(request: Request): string | undefined {
        if (!options.trustProxy) {
            return undefined;
        }

        return request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || undefined;
    }

    /** A browser's request: an Origin, when sent, is listed; a write needs one and the surface header. */
    function browserRefusal(request: Request, write: boolean): Response | null {
        const origin = request.headers.get("origin");

        if (origin !== null && !listed.has(origin)) {
            return authRefuse(403, "origin", "This request does not come from a listed client of this server.");
        }

        if (origin === null && request.method !== "GET" && request.method !== "HEAD") {
            return authRefuse(403, "origin", "A browser's request that is not a GET needs its origin.");
        }

        if (write && !hasSurfaceHeader(request)) {
            return surfaceRefusal();
        }

        return null;
    }

    /** The person of a request; null: it carries no credential; a Response: the refusal to send. */
    async function credentialOf(request: Request, write: boolean): Promise<Credential | Response | null> {
        const bearer = bearerToken(request);

        if (bearer !== null) {
            const device = await devices.authenticate(bearer);
            const admitted = device === null ? null : admittedOf(options.db(), device);
            return admitted === null ? notSignedIn(false) : { via: "bearer", admitted };
        }

        const cookie = cookieOf(request);

        if (cookie === null) {
            return null;
        }

        const refused = browserRefusal(request, write);

        if (refused !== null) {
            return refused;
        }

        const device = await devices.authenticate(cookie);
        const admitted = device === null ? null : admittedOf(options.db(), device);
        return admitted === null ? notSignedIn(true) : { via: "cookie", admitted };
    }

    /** The request's person as the store holds it now; null when the credential no longer admits anybody. */
    async function stillAdmitted(request: Request, write: boolean): Promise<AdmittedPerson | null> {
        const credential = await credentialOf(request, write);
        return credential === null || credential instanceof Response ? null : credential.admitted;
    }

    /** The link rule: the person a proof names, the session it answers, and the device it makes. */
    async function settle(request: Request, proven: Proven, session: AdmittedPerson | null): Promise<Response> {
        const db = options.db();
        const now = new Date().toISOString();
        const kept = await keepOf(request);
        const key = { provider: proven.provider, subject: proven.subject };
        let person: PersonId;

        if (proven.person !== undefined) {
            person = proven.person;
        } else if (proven.fresh === true) {
            if (session === null || !isPersonId(session.person.id)) {
                return authRefuse(401, "NOT_LINKED", "Sign in before you add a way to sign in.");
            }

            // The proof took a while: a device revoked meanwhile must not leave a way to sign in behind.
            const current = await stillAdmitted(request, false);

            if (current === null || current.person.id !== session.person.id) {
                return notSignedIn(false);
            }

            const owner = session.person.id;

            const saved = saveLink(db, { ...key, person: owner, label: proven.label, data: proven.data, now });

            if ("refused" in saved) {
                return authRefuse(409, "LINK_TAKEN", "This sign-in is linked already.");
            }

            log.info({ person: owner, provider: proven.provider }, "work entry: a person linked a way to sign in");
            return authJson(200, { linked: { provider: saved.provider, label: saved.label }, person: current.person });
        } else {
            const link = findLink(db, key);

            if (link === null) {
                return authRefuse(401, "NOT_LINKED", "This sign-in belongs to nobody in this store.");
            }

            touchLink(db, key, { ...(proven.data !== undefined ? { data: proven.data } : {}), now });
            person = link.person;
        }

        const live = admittedOf(db, { id: "-", subject: person });

        if (live === null) {
            log.info({ person, provider: proven.provider }, "work entry: a proof for a person without access");
            return authRefuse(401, "NO_ACCESS", "This person has no access to this store.");
        }

        const issued = await devices.issue({ name: kept.deviceName ?? proven.label, subject: person });

        // Revoked while the device was written: the device goes too, so a later un-revoke does not revive it.
        if (admittedOf(db, { id: issued.deviceId, subject: person }) === null) {
            await devices.revoke(issued.deviceId);
            return authRefuse(401, "NO_ACCESS", "This person has no access to this store.");
        }

        log.info(
            { person, device: issued.deviceId, provider: proven.provider, keep: kept.keep },
            "work entry: a person signed in"
        );
        const answer = { person: live.person, access: live.access, device: issued.deviceId };

        if (kept.keep === "token") {
            return authJson(200, { ...answer, token: issued.token });
        }

        return withCookie(authJson(200, answer), issued.token);
    }

    async function prove(request: Request, url: URL, provider: IdentityProvider): Promise<Response> {
        const origin = request.headers.get("origin");

        if (origin !== null && !listed.has(origin)) {
            return authRefuse(403, "origin", "This request does not come from a listed client of this server.");
        }

        // A form post of another page cannot set the header, so it cannot sign a browser in to another person.
        if (request.method === "POST" && !hasSurfaceHeader(request)) {
            return surfaceRefusal();
        }

        // A wrong code never drops the codes of other people, so the tries are bounded here: per address, and in one
        // shared budget for the requests without a known address (no trusted proxy).
        if (provider.face.kind === "code" && !codeTryAllowed(addressOf(request))) {
            return authRefuse(429, "TOO_MANY", "Too many tries; wait a few minutes.");
        }

        const credential = await credentialOf(request, false);
        const session = credential === null || credential instanceof Response ? null : credential.admitted;
        const ctx: IdentityContext = {
            session,
            links: {
                find: (subject) => findLink(options.db(), { provider: provider.id, subject }),
                ofPerson: (person) => linksOf(options.db(), person),
            },
            publicUrl: options.publicUrl,
            clientOrigins: options.clientOrigins,
            now: () => Date.now(),
        };
        const held = await heldRequest(request);

        if (held instanceof Response) {
            return held;
        }

        const result = await provider.handle(held, url, ctx);

        if (result === null) {
            return authRefuse(404, "NOT_FOUND", `No route ${url.pathname}.`);
        }

        return result instanceof Response ? result : settle(held, result, session);
    }

    async function codes(request: Request): Promise<Response> {
        const credential = await credentialOf(request, true);

        if (credential === null) {
            return notSignedIn(false);
        }

        if (credential instanceof Response) {
            return credential;
        }

        const held = await heldRequest(request);

        if (held instanceof Response) {
            return held;
        }

        const ask = await readAuthBody(held, codesAskSchema);

        if (ask instanceof Response) {
            return ask;
        }

        if (invite === null) {
            return authRefuse(404, "NO_INVITE", "This server makes no codes.");
        }

        // The body took a while: the right to make a code is the one the caller has now.
        const by = await stillAdmitted(request, true);

        if (by === null) {
            return notSignedIn(false);
        }

        let person: PersonId;

        if (ask.kind === "invite") {
            if (!accessAtLeast(by.access, "admin")) {
                return authRefuse(403, "NO_ACCESS", `An invite needs admin access; you have ${by.access}.`);
            }

            if (!isPersonId(ask.person) || admittedOf(options.db(), { id: "-", subject: ask.person }) === null) {
                return authRefuse(404, "NO_PERSON", "No person with access has this id.");
            }

            person = ask.person;
        } else {
            const own = by.person.id;

            if (!isPersonId(own)) {
                return notSignedIn(false);
            }

            person = own;
        }

        const made = invite.codeFor(person);
        log.info({ by: by.person.id, person, kind: ask.kind }, "work entry: a code was made");
        return authJson(200, made);
    }

    async function leave(request: Request): Promise<Response> {
        if (request.method !== "DELETE") {
            return authRefuse(405, "method", "Leaving is a DELETE.");
        }

        const credential = await credentialOf(request, true);

        if (credential instanceof Response && credential.status !== 401) {
            return credential;
        }

        if (credential === null || credential instanceof Response) {
            return withCookie(authJson(200, { left: false }), null);
        }

        await devices.revoke(credential.admitted.device);
        log.info(
            { person: credential.admitted.person.id, device: credential.admitted.device },
            "work entry: a device left"
        );
        return withCookie(authJson(200, { left: true }), null);
    }

    async function mine(request: Request, rest: string): Promise<Response> {
        const one = /^mine\/([^/]+)\/([^/]+)$/.exec(rest);
        const write = one !== null;

        if (request.method !== (write ? "DELETE" : "GET")) {
            return authRefuse(405, "method", write ? "Removing one is a DELETE." : "Mine answers GET.");
        }

        const credential = await credentialOf(request, write);

        if (credential === null) {
            return notSignedIn(false);
        }

        if (credential instanceof Response) {
            return credential;
        }

        const { person, access, device } = credential.admitted;
        const db = options.db();

        if (one === null) {
            const own = isPersonId(person.id) ? person.id : null;
            const listedDevices = (await devices.list())
                .filter((paired) => paired.subject === person.id)
                .map((paired) => ({
                    id: paired.id,
                    name: paired.name,
                    createdAt: paired.createdAt,
                    lastUsedAt: paired.lastUsedAt ?? null,
                    current: paired.id === device,
                }));
            const links = (own === null ? [] : linksOf(db, own)).map((link) => ({
                provider: link.provider,
                subject: link.subject,
                label: link.label,
                createdTs: link.createdTs,
                lastUsedTs: link.lastUsedTs,
            }));
            return authJson(200, { person, access, devices: listedDevices, links });
        }

        const kind = decodedSegment(one[1]);
        const id = decodedSegment(one[2]);

        if (kind === "device") {
            const own = (await devices.list()).filter((paired) => paired.subject === person.id);

            // Revoked while the list was read: a revoked device removes nothing.
            if (
                !own.some((paired) => paired.id === device) ||
                admittedOf(db, { id: device, subject: person.id }) === null
            ) {
                return notSignedIn(false);
            }

            const target = own.find((paired) => paired.id === id);

            if (target === undefined) {
                return authRefuse(404, "NOT_FOUND", "No such device of yours.");
            }

            await devices.revoke(id);
            log.info({ person: person.id, device: id }, "work entry: a person removed a device");
            const response = authJson(200, { removed: true });
            return id === device ? withCookie(response, null) : response;
        }

        if (!isPersonId(person.id) || !dropLink(db, { provider: kind, subject: id, person: person.id })) {
            return authRefuse(404, "NOT_FOUND", "No such sign-in of yours.");
        }

        log.info({ person: person.id, provider: kind }, "work entry: a person removed a way to sign in");
        return authJson(200, { removed: true });
    }

    return {
        kind: "people",
        identity: (origin) =>
            providers
                .filter(
                    (provider) =>
                        provider.available?.({
                            publicUrl: options.publicUrl,
                            clientOrigins: options.clientOrigins,
                            origin,
                        }) ?? true
                )
                .map((provider) => ({ id: provider.id, face: provider.face.kind })),

        async own(request, url) {
            if (!url.pathname.startsWith(IDENTITY_AUTH_PREFIX)) {
                return null;
            }

            const rest = url.pathname.slice(IDENTITY_AUTH_PREFIX.length);

            if (rest === "codes") {
                return codes(request);
            }

            if (rest === "session") {
                return leave(request);
            }

            if (rest === "mine" || rest.startsWith("mine/")) {
                return mine(request, rest);
            }

            const provider = providers.find((candidate) => rest.startsWith(`${candidate.id}/`));
            return provider === undefined
                ? authRefuse(404, "NOT_FOUND", `No route ${url.pathname}.`)
                : prove(request, url, provider);
        },

        async admit(request, ask) {
            const credential = await credentialOf(request, ask.write);

            if (credential === null) {
                return notSignedIn(false);
            }

            if (credential instanceof Response) {
                return credential;
            }

            const { via, admitted } = credential;
            return {
                admitted,
                caller: (claims, project) => ({
                    kind: "person",
                    admitted,
                    project,
                    claims: via === "cookie" ? WEB_CLAIMS : (claims ?? MACHINE_CLAIMS),
                }),
            };
        },

        cors(request): Record<string, string> {
            const origin = request.headers.get("origin");

            if (origin === null || !clients.has(origin)) {
                return {};
            }

            return {
                "Access-Control-Allow-Origin": origin,
                "Access-Control-Allow-Credentials": "true",
                "Access-Control-Allow-Headers": "content-type, authorization, x-work-surface",
                "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE",
                "Access-Control-Max-Age": "600",
                Vary: "Origin",
            };
        },
    };
}
