import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceStore } from "@genesiscz/utils/device-pairing/device-store";
import { SafeJSON } from "@genesiscz/utils/json";
import { addPerson, admittedOf, findLink, linksOf, saveLink, touchLink } from "@genesiscz/utils/work/people/store";
import type { AdmittedPerson, Person } from "@genesiscz/utils/work/people/types";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { z } from "zod";
import { IDENTITY_PROVIDERS } from "./index";
import { inviteProvider } from "./invite";
import { PASSKEY_CHALLENGE_TTL_MS, passkeyLinkDataSchema } from "./passkey";
import { authRefuse, type IdentityContext, type IdentityFace, type Proven, stepOf } from "./types";

const ORIGIN = "http://localhost:3079";
const RP_ID = "localhost";
const NOW = "2026-12-17T10:00:00.000Z";

let db: Database;
let dir: string;
let devices: DeviceStore;
let clock: number;
let dana: Person;
let alice: Person;

beforeEach(() => {
    db = openWorkDb(":memory:");
    dir = mkdtempSync(join(tmpdir(), "work-identity-"));
    clock = Date.parse(NOW);
    devices = new DeviceStore({ file: join(dir, "devices.json"), tokenPrefix: "gtwork_", now: () => clock });
    dana = addPerson(db, { handle: "dana", name: "Dana", access: "admin", now: NOW });
    alice = addPerson(db, { handle: "alice", name: "Alice", access: "member", now: NOW });
});

afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
});

function sessionOf(person: Person): AdmittedPerson {
    const admitted = admittedOf(db, { id: `device-${person.handle}`, subject: person.id });

    if (admitted === null) {
        throw new Error(`${person.handle} is not admitted`);
    }

    return admitted;
}

function ctxOf(provider: string, session: AdmittedPerson | null, publicUrl = ORIGIN): IdentityContext {
    return {
        session,
        links: { find: (subject) => findLink(db, { provider, subject }), ofPerson: (person) => linksOf(db, person) },
        publicUrl,
        now: () => clock,
    };
}

function post(provider: string, step: string, body: unknown): { request: Request; url: URL } {
    const url = new URL(`${ORIGIN}/api/work/auth/${provider}/${step}`);
    const request = new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: typeof body === "string" ? body : SafeJSON.stringify(body, { strict: true }),
    });
    return { request, url };
}

function isProven(value: unknown): value is Proven {
    return typeof value === "object" && value !== null && !(value instanceof Response) && "subject" in value;
}

async function errorOf(value: unknown): Promise<{ status: number; error: string }> {
    if (!(value instanceof Response)) {
        throw new Error(`expected a Response, got ${SafeJSON.stringify(value, { strict: true })}`);
    }

    const body = z.object({ error: z.string() }).parse(SafeJSON.parse(await value.text(), { strict: true }));
    return { status: value.status, error: body.error };
}

async function challengeOf(value: unknown): Promise<string> {
    if (!(value instanceof Response) || value.status !== 200) {
        throw new Error("expected the options of a ceremony");
    }

    return z.object({ challenge: z.string() }).parse(SafeJSON.parse(await value.text(), { strict: true })).challenge;
}

// ---- a software authenticator: a P-256 key made in the test, CBOR and DER written by hand ----

type Cbor = number | string | Uint8Array | Map<Cbor, Cbor>;

function concat(...parts: ArrayLike<number>[]): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;

    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }

    return out;
}

function cborHead(major: number, n: number): number[] {
    if (n < 24) {
        return [(major << 5) | n];
    }

    if (n < 256) {
        return [(major << 5) | 24, n];
    }

    return [(major << 5) | 25, n >> 8, n & 255];
}

function cbor(value: Cbor): Uint8Array<ArrayBuffer> {
    if (typeof value === "number") {
        return concat(value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value));
    }

    if (typeof value === "string") {
        const bytes = new TextEncoder().encode(value);
        return concat(cborHead(3, bytes.length), bytes);
    }

    if (value instanceof Uint8Array) {
        return concat(cborHead(2, value.length), value);
    }

    return concat(cborHead(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)]));
}

function derOf(raw: Uint8Array): Uint8Array<ArrayBuffer> {
    const int = (bytes: Uint8Array): number[] => {
        let start = 0;

        while (start < bytes.length - 1 && bytes[start] === 0) {
            start++;
        }

        const trimmed = [...bytes.slice(start)];
        const body = (trimmed[0] ?? 0) & 0x80 ? [0, ...trimmed] : trimmed;
        return [0x02, body.length, ...body];
    };
    const seq = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
    return concat([0x30, seq.length], seq);
}

function u32(n: number): number[] {
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function b64u(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString("base64url");
}

function clientData(type: string, challenge: string, origin: string): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(
        SafeJSON.stringify({ type, challenge, origin, crossOrigin: false }, { strict: true })
    );
}

async function softAuthenticator() {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const credId = crypto.getRandomValues(new Uint8Array(16));
    const id = b64u(credId);
    const rpIdHash = await sha256(new TextEncoder().encode(RP_ID));

    return {
        id,

        async register(challenge: string, origin = ORIGIN) {
            const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
            const x = new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"));
            const y = new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"));
            const cose = cbor(
                new Map<Cbor, Cbor>([
                    [1, 2],
                    [3, -7],
                    [-1, 1],
                    [-2, x],
                    [-3, y],
                ])
            );
            const authData = concat(rpIdHash, [0x45], u32(0), new Uint8Array(16), [0, credId.length], credId, cose);
            const attestation = cbor(
                new Map<Cbor, Cbor>([
                    ["fmt", "none"],
                    ["attStmt", new Map()],
                    ["authData", authData],
                ])
            );

            return {
                id,
                rawId: id,
                type: "public-key",
                response: {
                    clientDataJSON: b64u(clientData("webauthn.create", challenge, origin)),
                    attestationObject: b64u(attestation),
                    transports: ["internal"],
                },
            };
        },

        async login(challenge: string, counter: number, origin = ORIGIN) {
            const data = clientData("webauthn.get", challenge, origin);
            const authData = concat(rpIdHash, [0x05], u32(counter));
            const signed = concat(authData, await sha256(data));
            const raw = new Uint8Array(
                await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, signed)
            );

            return {
                id,
                rawId: id,
                type: "public-key",
                response: {
                    clientDataJSON: b64u(data),
                    authenticatorData: b64u(authData),
                    signature: b64u(derOf(raw)),
                },
            };
        },
    };
}

const passkey = () => IDENTITY_PROVIDERS.passkey({ enabled: true, rpName: "Work" }, { devices });

/** Registers a passkey for a person and links it, as the people entry does for a `fresh` proof. */
async function registered(person: Person) {
    const provider = passkey();
    const authenticator = await softAuthenticator();
    const ctx = ctxOf("passkey", sessionOf(person));
    const options = post("passkey", "register/options", {});
    const challenge = await challengeOf(await provider.handle(options.request, options.url, ctx));
    const verify = post("passkey", "register/verify", {
        response: await authenticator.register(challenge),
        label: "Laptop",
    });
    const proven = await provider.handle(verify.request, verify.url, ctx);

    if (!isProven(proven)) {
        throw new Error(`registration failed: ${SafeJSON.stringify(await errorOf(proven), { strict: true })}`);
    }

    saveLink(db, {
        provider: proven.provider,
        subject: proven.subject,
        person: person.id,
        label: proven.label,
        data: proven.data,
        now: NOW,
    });

    return { provider, authenticator, proven };
}

async function login(
    provider: ReturnType<typeof passkey>,
    authenticator: Awaited<ReturnType<typeof softAuthenticator>>,
    counter: number
) {
    const ctx = ctxOf("passkey", null);
    const options = post("passkey", "login/options", {});
    const challenge = await challengeOf(await provider.handle(options.request, options.url, ctx));
    const verify = post("passkey", "login/verify", { response: await authenticator.login(challenge, counter) });
    return { result: await provider.handle(verify.request, verify.url, ctx), challenge };
}

/** What the people entry does after a sign-in: keeps the new counter on the link. */
function keepCounter(_person: Person, proven: Proven): void {
    touchLink(db, { provider: proven.provider, subject: proven.subject }, { data: proven.data, now: NOW });
}

describe("invite provider", () => {
    test("proves the person a code was bound to, once", async () => {
        expect(IDENTITY_PROVIDERS.invite).toBe(inviteProvider);
        const provider = inviteProvider({ ttlMinutes: 10 }, { devices });
        const { code, expiresTs } = provider.codeFor(alice.id);
        expect(Date.parse(expiresTs) - clock).toBe(10 * 60_000);

        const redeem = post("invite", "redeem", { code, deviceName: "alice phone", keep: "cookie" });
        const proven = await provider.handle(redeem.request, redeem.url, ctxOf("invite", null));
        expect(proven).toEqual({ provider: "invite", subject: alice.id, label: "alice phone", person: alice.id });
        expect(await redeem.request.json()).toMatchObject({ keep: "cookie" });
        expect(await devices.list()).toEqual([]);

        const again = post("invite", "redeem", { code, deviceName: "alice phone" });
        expect(await errorOf(await provider.handle(again.request, again.url, ctxOf("invite", null)))).toEqual({
            status: 401,
            error: "BAD_CODE",
        });
    });

    test("refuses a wrong code, an expired code and a code bound to nobody", async () => {
        const provider = inviteProvider({ ttlMinutes: 1 }, { devices });
        const ctx = ctxOf("invite", null);
        const wrong = post("invite", "redeem", { code: "AAAA-BBBB", deviceName: "x" });
        expect((await errorOf(await provider.handle(wrong.request, wrong.url, ctx))).error).toBe("BAD_CODE");

        const { code } = provider.codeFor(dana.id);
        clock += 60_001;
        const late = post("invite", "redeem", { code, deviceName: "x" });
        expect((await errorOf(await provider.handle(late.request, late.url, ctx))).error).toBe("BAD_CODE");

        const bare = devices.createPairingCode();
        const nobody = post("invite", "redeem", { code: bare.code, deviceName: "x" });
        expect((await errorOf(await provider.handle(nobody.request, nobody.url, ctx))).error).toBe("BAD_CODE");
        expect(await devices.list()).toEqual([]);
    });
});

describe("passkey provider", () => {
    test("registers a passkey for the signed-in person and signs in with it", async () => {
        const { provider, authenticator, proven } = await registered(dana);
        expect(proven).toMatchObject({ provider: "passkey", subject: authenticator.id, label: "Laptop", fresh: true });
        expect(passkeyLinkDataSchema.parse(proven.data)).toMatchObject({ counter: 0, transports: ["internal"] });

        const { result } = await login(provider, authenticator, 1);

        if (!isProven(result)) {
            throw new Error(`sign-in failed: ${SafeJSON.stringify(await errorOf(result), { strict: true })}`);
        }

        expect(result).toMatchObject({ provider: "passkey", subject: authenticator.id, label: "Laptop" });
        expect(result.person).toBeUndefined();
        expect(result.fresh).toBeUndefined();
        expect(passkeyLinkDataSchema.parse(result.data).counter).toBe(1);
        expect(findLink(db, { provider: "passkey", subject: authenticator.id })?.person).toBe(dana.id);
    });

    test("a sign-in from a listed client on the same site passes, and one from another site is refused", async () => {
        const { provider, authenticator } = await registered(dana);
        const tryFrom = async (origin: string, counter: number) => {
            const ctx = {
                ...ctxOf("passkey", null),
                clientOrigins: ["http://app.localhost:5173", "https://other.test"],
            };
            const options = post("passkey", "login/options", {});
            const challenge = await challengeOf(await provider.handle(options.request, options.url, ctx));
            const verify = post("passkey", "login/verify", {
                response: await authenticator.login(challenge, counter, origin),
            });
            return provider.handle(verify.request, verify.url, ctx);
        };

        expect(isProven(await tryFrom("http://app.localhost:5173", 1))).toBe(true);
        expect(isProven(await tryFrom("https://other.test", 2))).toBe(false);
    });

    test("an IP address is no site for a passkey, over https too; a domain name and localhost are", () => {
        const availableAt = (publicUrl: string) => passkey().available?.(ctxOf("passkey", null, publicUrl));

        expect(availableAt("https://192.0.2.10")).toBe(false);
        expect(availableAt("https://[2001:db8::1]:8443")).toBe(false);
        expect(availableAt("http://127.0.0.1:3079")).toBe(false);
        expect(availableAt("https://work.example.test")).toBe(true);
        expect(availableAt(ORIGIN)).toBe(true);
    });

    test("a registration needs a session, and the session that asked for the challenge", async () => {
        const provider = passkey();
        const authenticator = await softAuthenticator();
        const options = post("passkey", "register/options", {});
        expect((await errorOf(await provider.handle(options.request, options.url, ctxOf("passkey", null)))).error).toBe(
            "NO_SESSION"
        );

        const asked = post("passkey", "register/options", {});
        const challenge = await challengeOf(
            await provider.handle(asked.request, asked.url, ctxOf("passkey", sessionOf(dana)))
        );
        const verify = post("passkey", "register/verify", { response: await authenticator.register(challenge) });
        expect(
            (await errorOf(await provider.handle(verify.request, verify.url, ctxOf("passkey", sessionOf(alice))))).error
        ).toBe("PASSKEY_REFUSED");
    });

    test("a wrong challenge is refused on registration and on sign-in", async () => {
        const provider = passkey();
        const authenticator = await softAuthenticator();
        const ctx = ctxOf("passkey", sessionOf(dana));
        const asked = post("passkey", "register/options", {});
        await challengeOf(await provider.handle(asked.request, asked.url, ctx));
        const verify = post("passkey", "register/verify", { response: await authenticator.register("bm90LWFza2Vk") });
        expect((await errorOf(await provider.handle(verify.request, verify.url, ctx))).error).toBe("PASSKEY_REFUSED");

        const linked = await registered(alice);
        const login = post("passkey", "login/verify", {
            response: await linked.authenticator.login("bm90LWFza2Vk", 1),
        });
        expect(
            (await errorOf(await linked.provider.handle(login.request, login.url, ctxOf("passkey", null)))).error
        ).toBe("PASSKEY_REFUSED");
    });

    test("an expired challenge is refused", async () => {
        const { provider, authenticator } = await registered(dana);
        const ctx = ctxOf("passkey", null);
        const options = post("passkey", "login/options", {});
        const challenge = await challengeOf(await provider.handle(options.request, options.url, ctx));
        clock += PASSKEY_CHALLENGE_TTL_MS + 1;
        const verify = post("passkey", "login/verify", { response: await authenticator.login(challenge, 1) });
        expect((await errorOf(await provider.handle(verify.request, verify.url, ctx))).error).toBe("PASSKEY_REFUSED");
    });

    test("a replayed counter and a replayed answer are refused", async () => {
        const { provider, authenticator } = await registered(dana);
        const first = await login(provider, authenticator, 5);

        if (!isProven(first.result)) {
            throw new Error("the first sign-in failed");
        }

        keepCounter(dana, first.result);

        const replayedCounter = await login(provider, authenticator, 5);
        expect((await errorOf(replayedCounter.result)).error).toBe("PASSKEY_REFUSED");

        const lower = await login(provider, authenticator, 3);
        expect((await errorOf(lower.result)).error).toBe("PASSKEY_REFUSED");

        const replay = post("passkey", "login/verify", { response: await authenticator.login(first.challenge, 6) });
        expect((await errorOf(await provider.handle(replay.request, replay.url, ctxOf("passkey", null)))).error).toBe(
            "PASSKEY_REFUSED"
        );

        expect(isProven((await login(provider, authenticator, 6)).result)).toBe(true);
    });

    test("a flood of sign-in requests pushes nobody's challenge out", async () => {
        const { provider, authenticator } = await registered(dana);
        const ctx = ctxOf("passkey", null);
        const options = post("passkey", "login/options", {});
        const challenge = await challengeOf(await provider.handle(options.request, options.url, ctx));

        for (let at = 0; at < 1_100; at++) {
            const flood = post("passkey", "login/options", {});
            await provider.handle(flood.request, flood.url, ctx);
        }

        const verify = post("passkey", "login/verify", { response: await authenticator.login(challenge, 1) });
        expect(isProven(await provider.handle(verify.request, verify.url, ctx))).toBe(true);
    });

    test("one passkey signs in a bounded number of times within a challenge's lifetime", async () => {
        const { provider, authenticator } = await registered(dana);

        for (let at = 1; at <= 20; at++) {
            expect(isProven((await login(provider, authenticator, at)).result)).toBe(true);
        }

        expect((await errorOf((await login(provider, authenticator, 21)).result)).error).toBe("PASSKEY_REFUSED");
        clock += PASSKEY_CHALLENGE_TTL_MS + 1;
        expect(isProven((await login(provider, authenticator, 22)).result)).toBe(true);
    });

    test("an unknown passkey, plain HTTP and a turned-off provider are refused", async () => {
        const provider = passkey();
        const stranger = await softAuthenticator();
        const ctx = ctxOf("passkey", null);
        const options = post("passkey", "login/options", {});
        const challenge = await challengeOf(await provider.handle(options.request, options.url, ctx));
        const verify = post("passkey", "login/verify", { response: await stranger.login(challenge, 1) });
        expect((await errorOf(await provider.handle(verify.request, verify.url, ctx))).error).toBe("NOT_LINKED");

        const plain = post("passkey", "login/options", {});
        expect(
            (
                await errorOf(
                    await provider.handle(plain.request, plain.url, ctxOf("passkey", null, "http://work.example.com"))
                )
            ).error
        ).toBe("PASSKEY_NEEDS_HTTPS");

        const off = IDENTITY_PROVIDERS.passkey({ enabled: false, rpName: "Work" }, { devices });
        const asked = post("passkey", "login/options", {});
        expect((await errorOf(await off.handle(asked.request, asked.url, ctx))).error).toBe("PASSKEY_OFF");
    });

    test("it is available only where it can work: HTTPS or localhost, and turned on", () => {
        const provider = passkey();
        expect(provider.available?.({ publicUrl: "https://work.example.com" })).toBe(true);
        expect(provider.available?.({ publicUrl: "http://localhost:3279" })).toBe(true);
        expect(provider.available?.({ publicUrl: "http://127.0.0.1:3279" })).toBe(false);
        expect(provider.available?.({ publicUrl: "http://work.example.com" })).toBe(false);
        expect(provider.available?.({ publicUrl: "not a url" })).toBe(false);

        const off = IDENTITY_PROVIDERS.passkey({ enabled: false, rpName: "Work" }, { devices });
        expect(off.available?.({ publicUrl: "https://work.example.com" })).toBe(false);
        expect(IDENTITY_PROVIDERS.invite({ ttlMinutes: 10 }, { devices }).available).toBeUndefined();
    });
});

// ---- the contract every provider passes, a future hosted one included ----

interface AnyProvider {
    readonly id: string;
    readonly face: IdentityFace;
    handle(
        request: Request,
        url: URL,
        ctx: IdentityContext
    ): Promise<{ provider: string; subject: string } | Response | null>;
}

/** A provider of kind redirect, written as a later hosted provider would be: one object, no edit elsewhere. */
function fakeRedirectProvider(): AnyProvider {
    const states = new Set<string>();

    return {
        id: "hosted",
        face: { kind: "redirect", label: "Company sign-in" },

        async handle(request, url) {
            const step = stepOf(url, "hosted");

            if (step === null) {
                return null;
            }

            if (step === "start") {
                const state = crypto.randomUUID();
                states.add(state);
                return Response.redirect(`https://login.example.com/authorize?state=${state}`, 302);
            }

            if (step === "callback" && request.method === "GET") {
                const state = url.searchParams.get("state") ?? "";

                if (!states.delete(state)) {
                    return authRefuse(401, "BAD_STATE", "The sign-in state is unknown.");
                }

                return { provider: "hosted", subject: `user_${url.searchParams.get("code")}`, label: "Company" };
            }

            return authRefuse(404, "NOT_FOUND", `No step "${step}".`);
        },
    };
}

async function expectContract(provider: AnyProvider): Promise<void> {
    expect(["code", "ceremony", "redirect"]).toContain(provider.face.kind);
    expect(provider.face.label.length).toBeGreaterThan(0);
    const ctx = ctxOf(provider.id, null);

    for (const path of [
        "/api/work/call/about",
        "/api/work/auth/someone-else/redeem",
        `/api/work/auth/${provider.id}`,
    ]) {
        const url = new URL(`${ORIGIN}${path}`);
        expect(await provider.handle(new Request(url, { method: "POST", body: "{}" }), url, ctx)).toBeNull();
    }

    const unknown = post(provider.id, "no-such-step", {});
    const answer = await provider.handle(unknown.request, unknown.url, ctx);
    expect(answer).toBeInstanceOf(Response);
    expect(answer instanceof Response ? answer.status : 0).toBe(404);

    const junk = post(provider.id, "no-such-step", "not json");
    expect(await provider.handle(junk.request, junk.url, ctx)).toBeInstanceOf(Response);
}

describe("provider contract", () => {
    test("every provider of the table passes it", async () => {
        await expectContract(IDENTITY_PROVIDERS.invite({ ttlMinutes: 10 }, { devices }));
        await expectContract(passkey());
    });

    test("a redirect provider written in its own place passes it and proves a subject", async () => {
        const hosted = fakeRedirectProvider();
        await expectContract(hosted);

        const startUrl = new URL(`${ORIGIN}/api/work/auth/hosted/start`);
        const start = await hosted.handle(new Request(startUrl), startUrl, ctxOf("hosted", null));
        const location = start instanceof Response ? (start.headers.get("location") ?? "") : "";
        const state = new URL(location).searchParams.get("state");

        const back = new URL(`${ORIGIN}/api/work/auth/hosted/callback?state=${state}&code=42`);
        const proven: unknown = await hosted.handle(new Request(back), back, ctxOf("hosted", null));
        expect(proven).toEqual({
            provider: "hosted",
            subject: "user_42",
            label: "Company",
        });
        expect(await errorOf(await hosted.handle(new Request(back), back, ctxOf("hosted", null)))).toEqual({
            status: 401,
            error: "BAD_STATE",
        });
    });
});
