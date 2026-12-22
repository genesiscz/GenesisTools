import { logger } from "@genesiscz/utils/logger";
import {
    type AuthenticationResponseJSON,
    generateAuthenticationOptions,
    generateRegistrationOptions,
    type RegistrationResponseJSON,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { z } from "zod";
import {
    authJson,
    authRefuse,
    type IdentityConfig,
    type IdentityContext,
    type IdentityProvider,
    isPersonId,
    type Proven,
    readAuthBody,
    stepOf,
} from "../types";

const log = logger.child({ component: "work:identity:passkey" });

/** A challenge lives in the memory of the process for 5 minutes, like a pairing code; a restart drops it. */
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60_000;
/** At most this many open challenges: login options need no session, so the table must not grow without a bound. */
const MAX_PENDING_CHALLENGES = 1_000;

/** What a passkey link keeps in `person_identities.data`. The entry saves it on register and after each sign-in. */
export const passkeyLinkDataSchema = z.object({
    publicKey: z.string().min(1),
    counter: z.number().int().min(0),
    transports: z.array(z.string()).optional(),
});
export type PasskeyLinkData = z.infer<typeof passkeyLinkDataSchema>;

const credentialId = z.string().min(1).max(1_024);
const attachment = z.enum(["platform", "cross-platform"]).optional();

const registerSchema = z.object({
    response: z.object({
        id: credentialId,
        rawId: credentialId,
        type: z.literal("public-key"),
        authenticatorAttachment: attachment,
        response: z.object({
            clientDataJSON: z.string(),
            attestationObject: z.string(),
            authenticatorData: z.string().optional(),
            transports: z.array(z.string()).max(8).optional(),
            publicKeyAlgorithm: z.number().optional(),
            publicKey: z.string().optional(),
        }),
    }),
    label: z.string().trim().min(1).max(80).optional(),
});

const loginSchema = z.object({
    response: z.object({
        id: credentialId,
        rawId: credentialId,
        type: z.literal("public-key"),
        authenticatorAttachment: attachment,
        response: z.object({
            clientDataJSON: z.string(),
            authenticatorData: z.string(),
            signature: z.string(),
            userHandle: z.string().optional(),
        }),
    }),
});

const emptySchema = z.object({});

interface Pending {
    expiresAt: number;
    /** The person a registration challenge was made for; null for a sign-in challenge. */
    person: string | null;
}

/** Open challenges of one provider, keyed by the challenge itself. A challenge is taken once. */
class Challenges {
    private readonly pending = new Map<string, Pending>();

    add(challenge: string, person: string | null, now: number): void {
        this.sweep(now);

        while (this.pending.size >= MAX_PENDING_CHALLENGES) {
            const oldest = this.pending.keys().next();

            if (oldest.done) {
                break;
            }

            this.pending.delete(oldest.value);
        }

        this.pending.set(challenge, { expiresAt: now + PASSKEY_CHALLENGE_TTL_MS, person });
    }

    take(challenge: string, now: number): Pending | null {
        this.sweep(now);
        const found = this.pending.get(challenge) ?? null;
        this.pending.delete(challenge);
        return found;
    }

    private sweep(now: number): void {
        for (const [challenge, entry] of this.pending) {
            if (entry.expiresAt <= now) {
                this.pending.delete(challenge);
            }
        }
    }
}

interface Site {
    /** The public address's origin, then each client origin that may use a passkey of this RP ID. */
    origins: string[];
    rpID: string;
}

/** An IPv4 or IPv6 literal; the URL parser has already written every IPv4 form as four decimal parts. */
function isIpLiteral(hostname: string): boolean {
    return hostname.startsWith("[") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname);
}

/** A host a browser runs a passkey ceremony for: a domain name over HTTPS, or localhost. WebAuthn refuses an IP. */
function isSecureOrigin(url: URL): boolean {
    const local = url.hostname === "localhost" || url.hostname.endsWith(".localhost");

    if (isIpLiteral(url.hostname)) {
        return false;
    }

    return url.protocol === "https:" || (url.protocol === "http:" && local);
}

/** WebAuthn needs a secure context: HTTPS, or localhost, on a domain name. The RP ID is the host of the public address. */
function siteOf(publicUrl: string, clientOrigins: readonly string[] = []): Site | Response {
    let url: URL;

    try {
        url = new URL(publicUrl);
    } catch (error) {
        log.warn({ error }, "the public address is not a URL");
        return authRefuse(500, "PASSKEY_NO_ADDRESS", "The server has no valid public address for passkeys.");
    }

    if (!isSecureOrigin(url)) {
        return authRefuse(
            400,
            "PASSKEY_NEEDS_HTTPS",
            "Passkeys need an HTTPS address with a domain name (or localhost), not an IP address."
        );
    }

    // WebAuthn lets a page use a passkey of an RP ID only when the page's host is that host or one under it.
    const rpID = url.hostname;
    const clients = clientOrigins.flatMap((origin) => {
        try {
            const client = new URL(origin);
            const sameSite = client.hostname === rpID || client.hostname.endsWith(`.${rpID}`);
            return sameSite && isSecureOrigin(client) && client.origin !== url.origin ? [client.origin] : [];
        } catch (error) {
            log.warn({ error, origin }, "a client origin is not a URL");
            return [];
        }
    });

    return { origins: [url.origin, ...clients], rpID };
}

function toBase64Url(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("base64url");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
    const decoded = Buffer.from(text, "base64url");
    const bytes = new Uint8Array(new ArrayBuffer(decoded.length));
    bytes.set(decoded);
    return bytes;
}

function passkeyDataOf(data: unknown): PasskeyLinkData | null {
    const parsed = passkeyLinkDataSchema.safeParse(data);
    return parsed.success ? parsed.data : null;
}

/**
 * Registers a passkey for the signed-in person (`register/options`, `register/verify`: the proof is `fresh`, so the
 * entry links it to the session's person) and signs in with a discoverable passkey (`login/options`,
 * `login/verify`: the proof names the credential, and its `data` carries the new counter for the entry to save).
 */
export function passkeyProvider(config: IdentityConfig["passkey"]): IdentityProvider {
    const challenges = new Challenges();

    async function registerOptions(ctx: IdentityContext, site: Site): Promise<Response> {
        const session = ctx.session;

        if (session === null) {
            return authRefuse(401, "NO_SESSION", "Sign in before you add a passkey.");
        }

        const personId = session.person.id;

        if (!isPersonId(personId)) {
            return authRefuse(401, "NO_SESSION", "Sign in before you add a passkey.");
        }

        const exclude = ctx.links
            .ofPerson(personId)
            .filter((link) => link.provider === "passkey")
            .map((link) => ({ id: link.subject, transports: passkeyDataOf(link.data)?.transports }));
        const options = await generateRegistrationOptions({
            rpName: config.rpName,
            rpID: site.rpID,
            userName: session.person.handle,
            userDisplayName: session.person.name,
            userID: new TextEncoder().encode(session.person.id),
            attestationType: "none",
            excludeCredentials: exclude,
            authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
        });
        challenges.add(options.challenge, personId, ctx.now());

        return authJson(200, options);
    }

    async function registerVerify(request: Request, ctx: IdentityContext, site: Site): Promise<Proven | Response> {
        const session = ctx.session;

        if (session === null) {
            return authRefuse(401, "NO_SESSION", "Sign in before you add a passkey.");
        }

        const body = await readAuthBody(request, registerSchema);

        if (body instanceof Response) {
            return body;
        }

        const response: RegistrationResponseJSON = { ...body.response, clientExtensionResults: {} };

        try {
            const verified = await verifyRegistrationResponse({
                response,
                expectedChallenge: (challenge) => challenges.take(challenge, ctx.now())?.person === session.person.id,
                expectedOrigin: site.origins,
                expectedRPID: site.rpID,
                requireUserVerification: false,
            });

            if (!verified.verified) {
                return authRefuse(401, "PASSKEY_REFUSED", "The passkey could not be verified.");
            }

            const credential = verified.registrationInfo.credential;
            const data: PasskeyLinkData = {
                publicKey: toBase64Url(credential.publicKey),
                counter: credential.counter,
                transports: credential.transports ?? body.response.response.transports,
            };

            return { provider: "passkey", subject: credential.id, label: body.label ?? "Passkey", data, fresh: true };
        } catch (error) {
            log.debug({ error }, "a passkey registration was refused");
            return authRefuse(401, "PASSKEY_REFUSED", "The passkey could not be verified.");
        }
    }

    async function loginOptions(request: Request, ctx: IdentityContext, site: Site): Promise<Response> {
        const body = await readAuthBody(request, emptySchema);

        if (body instanceof Response) {
            return body;
        }

        const options = await generateAuthenticationOptions({ rpID: site.rpID, userVerification: "preferred" });
        challenges.add(options.challenge, null, ctx.now());

        return authJson(200, options);
    }

    async function loginVerify(request: Request, ctx: IdentityContext, site: Site): Promise<Proven | Response> {
        const body = await readAuthBody(request, loginSchema);

        if (body instanceof Response) {
            return body;
        }

        const link = ctx.links.find(body.response.id);
        const stored = link === null ? null : passkeyDataOf(link.data);

        if (link === null || stored === null) {
            return authRefuse(401, "NOT_LINKED", "This passkey belongs to nobody in this store.");
        }

        const response: AuthenticationResponseJSON = { ...body.response, clientExtensionResults: {} };

        try {
            const verified = await verifyAuthenticationResponse({
                response,
                expectedChallenge: (challenge) => challenges.take(challenge, ctx.now()) !== null,
                expectedOrigin: site.origins,
                expectedRPID: site.rpID,
                credential: {
                    id: link.subject,
                    publicKey: fromBase64Url(stored.publicKey),
                    counter: stored.counter,
                    transports: stored.transports,
                },
                requireUserVerification: false,
            });

            if (!verified.verified) {
                return authRefuse(401, "PASSKEY_REFUSED", "The passkey could not be verified.");
            }

            const data: PasskeyLinkData = { ...stored, counter: verified.authenticationInfo.newCounter };
            return { provider: "passkey", subject: link.subject, label: link.label, data };
        } catch (error) {
            log.debug({ error }, "a passkey sign-in was refused");
            return authRefuse(401, "PASSKEY_REFUSED", "The passkey could not be verified.");
        }
    }

    return {
        id: "passkey",
        face: { kind: "ceremony", label: "Passkey" },

        available(ctx) {
            return config.enabled && !(siteOf(ctx.publicUrl, ctx.clientOrigins) instanceof Response);
        },

        async handle(request, url, ctx) {
            const step = stepOf(url, "passkey");

            if (step === null) {
                return null;
            }

            if (!config.enabled) {
                return authRefuse(404, "PASSKEY_OFF", "Passkeys are turned off on this server.");
            }

            const site = siteOf(ctx.publicUrl, ctx.clientOrigins);

            if (site instanceof Response) {
                return site;
            }

            if (request.method !== "POST") {
                return authRefuse(405, "METHOD_NOT_ALLOWED", "This route takes POST.");
            }

            switch (step) {
                case "register/options":
                    return registerOptions(ctx, site);
                case "register/verify":
                    return registerVerify(request, ctx, site);
                case "login/options":
                    return loginOptions(request, ctx, site);
                case "login/verify":
                    return loginVerify(request, ctx, site);
                default:
                    return authRefuse(404, "NOT_FOUND", `The passkey provider has no step "${step}".`);
            }
        },
    };
}
