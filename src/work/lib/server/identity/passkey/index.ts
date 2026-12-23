import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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

/** Open registrations of one person; more than this drops that person's oldest, never somebody else's. */
const MAX_REGISTRATIONS_PER_PERSON = 5;
/** Sign-ins with one passkey inside one challenge lifetime; it bounds the list of spent challenges. */
const MAX_SIGN_INS_PER_PASSKEY = 20;
const NONCE_BYTES = 16;
const EXPIRY_BYTES = 8;
const MAC_BYTES = 32;

interface Pending {
    expiresAt: number;
    /** A registration's person; a sign-in's passkey. */
    owner: string;
}

function sweep(entries: Map<string, Pending>, now: number): void {
    for (const [challenge, entry] of entries) {
        if (entry.expiresAt <= now) {
            entries.delete(challenge);
        }
    }
}

/** Open registration challenges, keyed by the challenge itself and taken once. Only a signed-in person adds one. */
class Registrations {
    private readonly pending = new Map<string, Pending>();

    add(challenge: string, person: string, now: number): void {
        sweep(this.pending, now);
        const own = [...this.pending].filter(([, entry]) => entry.owner === person);

        for (const [old] of own.slice(0, Math.max(0, own.length - MAX_REGISTRATIONS_PER_PERSON + 1))) {
            this.pending.delete(old);
        }

        this.pending.set(challenge, { expiresAt: now + PASSKEY_CHALLENGE_TTL_MS, owner: person });
    }

    take(challenge: string, now: number): Pending | null {
        sweep(this.pending, now);
        const found = this.pending.get(challenge) ?? null;
        this.pending.delete(challenge);
        return found;
    }
}

/**
 * Sign-in challenges. Anyone may ask for one, so the server keeps none: a challenge carries its expiry under a MAC of
 * this process, and no flood of requests can push another person's out. Only a verified sign-in is remembered.
 */
class SignIns {
    private readonly key = randomBytes(MAC_BYTES);
    private readonly spent = new Map<string, Pending>();

    issue(now: number): Uint8Array<ArrayBuffer> {
        const head = Buffer.alloc(EXPIRY_BYTES + NONCE_BYTES);
        head.writeBigUInt64BE(BigInt(now + PASSKEY_CHALLENGE_TTL_MS));
        randomBytes(NONCE_BYTES).copy(head, EXPIRY_BYTES);
        const bytes = new Uint8Array(new ArrayBuffer(head.length + MAC_BYTES));
        bytes.set(head);
        bytes.set(this.mac(head), head.length);
        return bytes;
    }

    isOpen(challenge: string, now: number): boolean {
        const expiresAt = this.expiryOf(challenge);
        return expiresAt !== null && expiresAt > now && !this.spent.has(challenge);
    }

    /** Marks a verified challenge as used; false when it is used already, or the passkey used its share. */
    spend(challenge: string, passkey: string, now: number): boolean {
        sweep(this.spent, now);
        const expiresAt = this.expiryOf(challenge);
        const used = [...this.spent.values()].filter((entry) => entry.owner === passkey).length;

        if (expiresAt === null || this.spent.has(challenge) || used >= MAX_SIGN_INS_PER_PASSKEY) {
            return false;
        }

        this.spent.set(challenge, { expiresAt, owner: passkey });
        return true;
    }

    private expiryOf(challenge: string): number | null {
        const bytes = Buffer.from(challenge, "base64url");

        if (bytes.length !== EXPIRY_BYTES + NONCE_BYTES + MAC_BYTES) {
            return null;
        }

        const head = bytes.subarray(0, EXPIRY_BYTES + NONCE_BYTES);

        if (!timingSafeEqual(this.mac(head), bytes.subarray(head.length))) {
            return null;
        }

        return Number(head.readBigUInt64BE());
    }

    private mac(head: Buffer): Buffer {
        return createHmac("sha256", this.key).update(head).digest();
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
    const registrations = new Registrations();
    const signIns = new SignIns();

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
        registrations.add(options.challenge, personId, ctx.now());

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
                expectedChallenge: (challenge) => registrations.take(challenge, ctx.now())?.owner === session.person.id,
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

        const options = await generateAuthenticationOptions({
            rpID: site.rpID,
            userVerification: "preferred",
            challenge: signIns.issue(ctx.now()),
        });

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

        let challenge = "";

        try {
            const verified = await verifyAuthenticationResponse({
                response,
                expectedChallenge: (asked) => {
                    challenge = asked;
                    return signIns.isOpen(asked, ctx.now());
                },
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

            // Spent here, with no wait since the check above: of two copies of one answer, one passes.
            if (!verified.verified || !signIns.spend(challenge, link.subject, ctx.now())) {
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
            const site = siteOf(ctx.publicUrl, ctx.clientOrigins);

            // A page the RP ID does not cover gets no control that could only fail there.
            return (
                config.enabled &&
                !(site instanceof Response) &&
                (ctx.origin === undefined || ctx.origin === null || site.origins.includes(ctx.origin))
            );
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
