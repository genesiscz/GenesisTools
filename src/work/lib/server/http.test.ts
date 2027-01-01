import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTimeout } from "@genesiscz/utils/async";
import type { DeviceStore } from "@genesiscz/utils/device-pairing/device-store";
import { SafeJSON } from "@genesiscz/utils/json";
import { okReply, type Reply } from "@genesiscz/utils/output/reply";
import type { ActorClaims, Caller, SecretSlot, WorkDoor } from "@genesiscz/utils/work/door";
import type { Item } from "@genesiscz/utils/work/model/item";
import { addPerson, findLink, setPerson } from "@genesiscz/utils/work/people/store";
import type { Person } from "@genesiscz/utils/work/people/types";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { createWorkFeed, type WorkChange } from "@genesiscz/utils/work/store/feed";
import { selectChanges } from "@genesiscz/utils/work/store/rows";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import { z } from "zod";
import { depositWorkHere } from "../../doors/service";
import { serverHost, workServerDeviceStore } from "../../hosts/server";
import { loopbackEntry } from "./entry";
import { createWorkHttpHandler } from "./http";
import { IDENTITY_PROVIDERS } from "./identity";
import { type InviteProvider, inviteProvider } from "./identity/invite";
import { authRefuse, type IdentityProvider, readAuthBody, stepOf } from "./identity/types";
import { peopleEntry, UNKNOWN_ADDRESS_CODE_TRIES } from "./people-entry";

const ORIGIN = "http://127.0.0.1:3078";
const PROJECT = "WebDoorTest";
const feed = createWorkFeed({ pollMs: 3_600_000 });
const handler = createWorkHttpHandler({
    entry: loopbackEntry({ allowedOrigins: [ORIGIN, "http://localhost:3078"] }),
    feed,
});

interface Ask {
    origin?: string | null;
    surface?: boolean;
    call?: Record<string, unknown>;
}

async function post(method: string, params: Record<string, unknown>, ask: Ask = {}): Promise<Response> {
    const origin = ask.origin === undefined ? ORIGIN : ask.origin;
    const response = await handler(
        new Request(`${ORIGIN}/api/work/call/${method}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(origin !== null ? { origin } : {}),
                ...(ask.surface === false ? {} : { "x-work-surface": "web" }),
            },
            body: SafeJSON.stringify({ params, call: { project: PROJECT, ...ask.call } }, { strict: true }),
        })
    );

    if (response === null) {
        throw new Error("the handler did not take the path");
    }

    return response;
}

async function data<T>(response: Response): Promise<T> {
    expect(response.status).toBe(200);
    const reply = (await response.json()) as Reply<T>;

    if (!reply.ok) {
        throw new Error(reply.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; "));
    }

    return reply.data;
}

describe("the web door", () => {
    test("a write with the dashboard's origin and the surface header is the owner's at the surface web; a read sees it", async () => {
        const made = await data<{ items: Item[] }>(await post("add", { title: "from the web", type: "epic" }));
        const id = made.items[0].id;
        const child = await data<{ items: Item[] }>(await post("add", { title: "below", type: "task", parent: id }));
        const out = await data<OutlineResult>(await post("outline", { root: id }, { origin: null, surface: false }));
        expect(out.nodes.map((node) => node.ref)).toEqual([id, child.items[0].id]);

        const db = openWorkDb();

        try {
            expect(selectChanges(db, id)[0].actor).toMatchObject({ kind: "owner", harness: "web", project: PROJECT });
        } finally {
            db.close();
        }
    });

    test("a write is refused without the header, without an origin and from another origin; a read from another origin too", async () => {
        const params = { title: "never made", type: "task" };
        expect((await post("add", params, { surface: false })).status).toBe(403);
        expect((await post("add", params, { origin: null })).status).toBe(403);
        expect((await post("add", params, { origin: "https://example.com" })).status).toBe(403);
        expect((await post("list", {}, { origin: "https://example.com" })).status).toBe(403);
        const listed = await data<{ title: string }[]>(await post("list", { project: PROJECT, q: "never" }));
        expect(listed).toEqual([]);
    });

    test("a foreign host name, an unknown method, bad params and a path of another door", async () => {
        const rebound = await handler(new Request("http://evil.example:3078/api/work/healthz"));
        expect(rebound?.status).toBe(403);
        expect((await post("nope", {})).status).toBe(400);
        const bad = await post("add", { title: "", type: "no-such-type" });
        expect(bad.status).toBe(400);
        expect(await bad.json()).toMatchObject({ error: "params" });
        expect(await handler(new Request(`${ORIGIN}/api/other`))).toBeNull();
        expect((await handler(new Request(`${ORIGIN}/api/work/call/list`)))?.status).toBe(405);
        const health = await handler(new Request(`${ORIGIN}/api/work/healthz`));
        expect(await health?.json()).toMatchObject({ ok: true });
    });

    test("a time nobody can read is refused as a parameter, not as a failure of the server", async () => {
        const reply = await post("changes", { since: "yesterday-ish" });
        expect(reply.status).toBe(400);
        expect(await reply.text()).toContain("neither a sequence number nor a time");
    });

    test("the events stream says hello, then reports a write with its item and its request id", async () => {
        const abort = new AbortController();
        const response = await handler(new Request(`${ORIGIN}/api/work/events`, { signal: abort.signal }));
        expect(response?.headers.get("content-type")).toBe("text/event-stream");
        const reader = response?.body?.getReader();
        const decoder = new TextDecoder();
        const next = async (wanted: string): Promise<string> => {
            const read = reader?.read() ?? Promise.reject(new Error("the events response has no body"));
            const chunk = await withTimeout(read, 3000, new Error(`no ${wanted} event within 3 seconds`));
            return decoder.decode(chunk.value);
        };

        try {
            expect(await next("hello")).toStartWith("event: hello\ndata: {");
            const made = await data<{ items: Item[] }>(
                await post("add", { title: "heard by the tab", type: "task" }, { call: { request: "web-req-1" } })
            );
            feed.check();
            const event = await next("changed");
            expect(event).toStartWith("event: changed\n");
            expect(SafeJSON.parse(event.split("data: ")[1], { strict: true })).toMatchObject({
                items: [made.items[0].id],
                requests: ["web-req-1"],
            });
        } finally {
            abort.abort();
        }
    });

    test("the timer alone reports a write of another connection: the feed watches no folder", async () => {
        const polled = createWorkFeed({ pollMs: 100 });
        let stop: (() => void) | undefined;

        try {
            const heard = new Promise<WorkChange>((resolve) => {
                stop = polled.subscribe(resolve);
            });
            const made = await data<{ items: Item[] }>(
                await post("add", { title: "heard by the timer", type: "task" })
            );
            const change = await Promise.race([heard, Bun.sleep(3000).then(() => null)]);
            expect(change?.items).toContain(made.items[0].id);
        } finally {
            stop?.();
        }
    });

    test("a body over the limit is refused while it streams, and the rest is never read", async () => {
        const chunk = new Uint8Array(256 * 1024).fill(32);

        for (const route of ["call/list", "attach/w_abc"]) {
            let pulled = 0;
            let cancelled = false;
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    pulled += 1;

                    if (pulled > 200) {
                        controller.close();
                    } else {
                        controller.enqueue(chunk);
                    }
                },
                cancel() {
                    cancelled = true;
                },
            });
            const response = await handler(
                new Request(`${ORIGIN}/api/work/${route}`, {
                    method: "POST",
                    headers: { origin: ORIGIN, "x-work-surface": "web" },
                    body,
                })
            );

            expect(response?.status).toBe(413);
            expect(cancelled).toBe(true);
            expect(pulled).toBeLessThan(100);
        }

        const declared = await handler(
            new Request(`${ORIGIN}/api/work/call/list`, {
                method: "POST",
                headers: { origin: ORIGIN, "content-length": "2000000" },
                body: "{}",
            })
        );
        expect(declared?.status).toBe(413);
    });
});

describe("a malformed address part", () => {
    test("a stored file or an attach under it is refused, not thrown", async () => {
        const served = await handler(new Request(`${ORIGIN}/api/work/attachment/w_abc/100%`));
        expect(served?.status).toBe(404);

        const attached = await handler(
            new Request(`${ORIGIN}/api/work/attach/100%?name=a.txt`, {
                method: "POST",
                headers: { origin: ORIGIN, "x-work-surface": "web" },
                body: "text",
            })
        );
        expect(attached?.status).toBe(200);
        expect(await attached?.json()).toMatchObject({ ok: false });
    });
});

describe("attachments through the web door (ADR 0059)", () => {
    async function attach(
        id: string,
        bytes: Uint8Array<ArrayBuffer>,
        ask: { surface?: boolean; request?: string } = {}
    ): Promise<Response> {
        const request = ask.request ?? crypto.randomUUID();
        const query = `name=${encodeURIComponent("shot one.png")}&request=${request}`;
        const response = await handler(
            new Request(`${ORIGIN}/api/work/attach/${id}?${query}`, {
                method: "POST",
                headers: {
                    "content-type": "image/png",
                    origin: ORIGIN,
                    ...(ask.surface === false ? {} : { "x-work-surface": "web" }),
                },
                body: new Blob([bytes]),
            })
        );

        if (response === null) {
            throw new Error("the handler did not take the path");
        }

        return response;
    }

    test("a pasted file is copied into the store's folder, the item points at the copy, and the door serves it", async () => {
        const made = await data<{ items: Item[] }>(await post("add", { title: "with a screenshot", type: "bug" }));
        const id = made.items[0].id;
        const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);

        expect((await attach(id, bytes, { surface: false })).status).toBe(403);
        await data<{ items: Item[] }>(await attach(id, bytes, { request: "web-upload-1" }));
        // The journal names the tab's own id, so that tab does not tell its person that the item changed elsewhere.
        const db = openWorkDb();
        expect(selectChanges(db, id).find((change) => change.kind === "pointed")?.request).toBe("web-upload-1");

        const shown = await data<{ pointers: { kind: string; target: string; meta?: Record<string, string> }[] }>(
            await post("show", { ref: id }, { origin: null, surface: false })
        );
        const file = shown.pointers.find((pointer) => pointer.kind === "file");
        expect(file?.target).toContain(`/work/attachments/${id}/`);
        expect(file?.target.endsWith("-shot-one.png")).toBe(true);
        expect(file?.meta).toEqual({ label: "shot one.png", mime: "image/png" });

        const name = file?.target.split("/").at(-1) ?? "";
        const served = await handler(new Request(`${ORIGIN}/api/work/attachment/${id}/${name}`));
        expect(served?.status).toBe(200);
        expect(new Uint8Array((await served?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(bytes);

        const escaped = await handler(new Request(`${ORIGIN}/api/work/attachment/${id}/..%2F..%2Fwork.db`));
        expect(escaped?.status).toBe(404);

        await data(await post("unpoint", { ref: id, kind: "file", target: file?.target ?? "" }));
        const after = await data<{ pointers: unknown[] }>(
            await post("show", { ref: id }, { origin: null, surface: false })
        );
        expect(after.pointers).toEqual([]);

        // The copy stays after its last pointer, so an undo finds it; the triggers run removes it 30 days later.
        expect(existsSync(file?.target ?? "")).toBe(true);
        const kept = await handler(new Request(`${ORIGIN}/api/work/attachment/${id}/${name}`));
        expect(kept?.status).toBe(200);
    });

    test("an uploaded page or drawing is a download, never a page of this dashboard; a picture stays inline", async () => {
        const made = await data<{ items: Item[] }>(await post("add", { title: "with active files", type: "bug" }));
        const id = made.items[0].id;

        for (const [name, active] of [
            ["page.html", true],
            ["drawing.svg", true],
            ["shot.png", false],
        ] as const) {
            const uploaded = await handler(
                new Request(`${ORIGIN}/api/work/attach/${id}?name=${name}`, {
                    method: "POST",
                    headers: { origin: ORIGIN, "x-work-surface": "web" },
                    body: new Blob([new Uint8Array([60, 33, 62])]),
                })
            );
            expect(uploaded?.status).toBe(200);
            const shown = await data<{ pointers: { target: string }[] }>(
                await post("show", { ref: id }, { origin: null, surface: false })
            );
            const kept = shown.pointers.map((pointer) => pointer.target.split("/").at(-1) ?? "");
            const file = kept.find((entry) => entry.endsWith(name)) ?? "";
            const served = await handler(new Request(`${ORIGIN}/api/work/attachment/${id}/${file}`));

            expect(served?.status).toBe(200);
            expect(served?.headers.get("x-content-type-options")).toBe("nosniff");
            expect(served?.headers.get("content-disposition")).toBe(active ? "attachment" : null);
            expect(served?.headers.get("content-security-policy")).toBe(active ? "sandbox" : null);
        }
    });

    test("a stored copy stays when its pointers go, also the last one", async () => {
        const first = (await data<{ items: Item[] }>(await post("add", { title: "first holder", type: "bug" })))
            .items[0];
        const second = (await data<{ items: Item[] }>(await post("add", { title: "second holder", type: "bug" })))
            .items[0];
        await data(await attach(first.id, new Uint8Array([137, 80, 78, 71, 9, 9])));
        const shown = await data<{ pointers: { kind: string; target: string }[] }>(
            await post("show", { ref: first.id }, { origin: null, surface: false })
        );
        const target = shown.pointers.find((pointer) => pointer.kind === "file")?.target ?? "";
        await data(await post("point", { ref: second.id, kind: "file", target }));

        await data(await post("unpoint", { ref: first.id, kind: "file", target }));
        expect(existsSync(target)).toBe(true);

        await data(await post("unpoint", { ref: second.id, kind: "file", target }));
        expect(existsSync(target)).toBe(true);
    });
});

describe("the people entry", () => {
    const PUBLIC = "https://work.example.test";
    const CLIENT = "https://app.example.test";
    const NOW = "2026-12-17T10:00:00.000Z";
    const SECRET = "s3cret-token-value";
    const AGENT: ActorClaims = {
        kind: "agent",
        harness: "claude",
        sessionId: "session-1",
        sessionTitle: null,
        model: null,
        host: null,
        subagentId: null,
        branch: null,
        commitSha: null,
    };

    let db: Database;
    let dir: string;
    let devices: DeviceStore;
    let invite: InviteProvider;
    let dana: Person;
    let alice: Person;
    let calls: { method: string; caller: Caller | undefined }[];
    let deposits: { slot: SecretSlot; secret: string }[];
    let people: (request: Request) => Promise<Response | null>;

    /** A ceremony provider without the ceremony: it proves what its step says, so the link rule can be tested. */
    const keyProvider: IdentityProvider = {
        id: "passkey",
        face: { kind: "ceremony", label: "Passkey" },
        async handle(request, url) {
            const step = stepOf(url, "passkey");

            if (step === null) {
                return null;
            }

            if (step === "register/verify") {
                return { provider: "passkey", subject: "cred-1", label: "Desk key", data: { counter: 1 }, fresh: true };
            }

            if (step === "login/verify") {
                const body = await readAuthBody(request, z.object({ id: z.string() }));
                return body instanceof Response
                    ? body
                    : { provider: "passkey", subject: body.id, label: "Desk key", data: { counter: 2 } };
            }

            return authRefuse(404, "NOT_FOUND", "no such step");
        },
    };

    beforeEach(() => {
        db = openWorkDb(":memory:");
        dir = mkdtempSync(join(tmpdir(), "work-entry-"));
        devices = workServerDeviceStore(join(dir, "devices.json"));
        invite = inviteProvider({ ttlMinutes: 10 }, { devices });
        dana = addPerson(db, { handle: "dana", name: "Dana", access: "admin", now: NOW });
        alice = addPerson(db, { handle: "alice", name: "Alice", access: "member", now: NOW });
        calls = [];
        deposits = [];
        // A host with a vault key, so a member meets the slot's own gate and not the missing capability.
        const host = serverHost({ devices, url: PUBLIC, vault: true });
        const door: WorkDoor = {
            async call(method, _params, options) {
                calls.push({ method, caller: options?.caller });
                return okReply(method, {});
            },
            async deposit(slot, secret, options) {
                const caller = options?.caller;

                if (caller?.kind === "person" && caller.admitted.access === "admin" && caller.claims.kind === "owner") {
                    deposits.push({ slot, secret });
                    // As the real deposit does: an empty secret keeps the saved one and reports no new one.
                    return okReply("deposit", { slot: slot.kind, saved: secret !== "" });
                }

                // Anyone else meets the real gate of the slot, which refuses before the vault.
                return depositWorkHere(slot, secret, { ...options, host });
            },
        };
        const entry = peopleEntry({
            db: () => db,
            devices,
            providers: [invite, keyProvider],
            clientOrigins: [CLIENT],
            publicUrl: PUBLIC,
            trustProxy: false,
        });
        people = createWorkHttpHandler({ entry, door, feed });
    });

    afterEach(() => {
        db.close();
        rmSync(dir, { recursive: true, force: true });
    });

    interface Send {
        method?: string;
        origin?: string | null;
        surface?: boolean;
        cookie?: string;
        bearer?: string;
        body?: unknown;
        text?: string;
        headers?: Record<string, string>;
    }

    async function send(path: string, ask: Send = {}): Promise<Response> {
        const origin = ask.origin === undefined ? PUBLIC : ask.origin;
        const body = ask.text ?? (ask.body === undefined ? undefined : SafeJSON.stringify(ask.body, { strict: true }));
        const response = await people(
            new Request(`${PUBLIC}${path}`, {
                method: ask.method ?? "POST",
                headers: {
                    ...(origin !== null ? { origin } : {}),
                    ...(ask.surface === false ? {} : { "x-work-surface": "web" }),
                    ...(ask.cookie !== undefined ? { cookie: `work_device=${ask.cookie}` } : {}),
                    ...(ask.bearer !== undefined ? { authorization: `Bearer ${ask.bearer}` } : {}),
                    ...ask.headers,
                },
                ...(body !== undefined ? { body } : {}),
            })
        );

        if (response === null) {
            throw new Error("the handler did not take the path");
        }

        return response;
    }

    async function errorOf(response: Response): Promise<string> {
        return z.object({ error: z.string() }).parse(await response.json()).error;
    }

    function cookieOf(response: Response): string {
        const set = response.headers.get("set-cookie") ?? "";
        return /work_device=([^;]*)/.exec(set)?.[1] ?? "";
    }

    async function redeem(code: string, keep: "cookie" | "token"): Promise<Response> {
        return send("/api/work/auth/invite/redeem", { body: { code, deviceName: "laptop", keep } });
    }

    async function tokenOf(person: Person): Promise<string> {
        const answer = await redeem(invite.codeFor(person.id).code, "token");
        return z.object({ token: z.string() }).parse(await answer.json()).token;
    }

    async function cookieFor(person: Person): Promise<string> {
        return cookieOf(await redeem(invite.codeFor(person.id).code, "cookie"));
    }

    function personCaller(at: number): Extract<Caller, { kind: "person" }> {
        const caller = calls[at]?.caller;

        if (caller?.kind !== "person") {
            throw new Error(`call ${at} has no person caller`);
        }

        return caller;
    }

    const list = { params: {}, call: { project: PROJECT } };
    const add = { params: { title: "from a person", type: "task" }, call: { project: PROJECT } };

    test("no token is 401; healthz is open and names the providers", async () => {
        const refused = await send("/api/work/call/list", { body: list });
        expect(refused.status).toBe(401);
        expect(await errorOf(refused)).toBe("NOT_SIGNED_IN");
        expect((await send("/api/work/events", { method: "GET", origin: null })).status).toBe(401);

        const health = await send("/api/work/healthz", { method: "GET", origin: null, surface: false });
        expect(await health.json()).toMatchObject({
            ok: true,
            api: 1,
            entry: "people",
            identity: [
                { id: "invite", face: "code" },
                { id: "passkey", face: "ceremony" },
            ],
        });
        expect(calls).toEqual([]);
    });

    test("healthz leaves out a provider that cannot work on this server", async () => {
        const plainHttp = "http://127.0.0.1:3279";
        const unavailable: IdentityProvider = {
            ...keyProvider,
            available: (ctx) => ctx.publicUrl !== plainHttp,
        };
        const entry = peopleEntry({
            db: () => db,
            devices,
            providers: [invite, unavailable],
            clientOrigins: [],
            publicUrl: plainHttp,
            trustProxy: false,
        });
        const health = await createWorkHttpHandler({
            entry,
            door: { call: async (method) => okReply(method, {}) },
            feed,
        })(new Request(`${plainHttp}/api/work/healthz`));

        expect(await health?.json()).toMatchObject({ entry: "people", identity: [{ id: "invite", face: "code" }] });
    });

    test("a join by code sets the cookie, and the browser is its person at web whatever its body says", async () => {
        const joined = await redeem(invite.codeFor(dana.id).code, "cookie");
        expect(joined.status).toBe(200);
        const set = joined.headers.get("set-cookie") ?? "";
        expect(set).toMatch(/^work_device=gtwork_\S+;/);
        expect(set).toContain("HttpOnly");
        expect(set).toContain("Secure");
        expect(set).toContain("SameSite=Lax");
        expect(set).toContain("Path=/api/work");
        const answer = await joined.json();
        expect(answer).toMatchObject({ person: { handle: "dana" }, access: "admin" });
        expect(answer).not.toHaveProperty("token");

        const read = await send("/api/work/call/list", {
            cookie: cookieOf(joined),
            surface: false,
            body: { ...list, caller: AGENT },
        });
        expect(read.status).toBe(200);
        const caller = personCaller(0);
        expect(caller.admitted.person.handle).toBe("dana");
        expect(caller.claims).toMatchObject({ kind: "owner", harness: "web" });
        expect(caller.project).toBe(PROJECT);

        const { code } = invite.codeFor(dana.id);
        // Another first letter of the code's own alphabet, so the code is wrong whatever letter it began with.
        const wrong = `${code[0] === "Z" ? "Y" : "Z"}${code.slice(1)}`;
        expect((await redeem(wrong, "cookie")).status).toBe(401);
    });

    test("a cookie write without the header is 403, so is one from another origin or with none", async () => {
        const cookie = await cookieFor(dana);
        expect((await send("/api/work/call/add", { cookie, surface: false, body: add })).status).toBe(403);
        expect(
            (await send("/api/work/call/add", { cookie, origin: "https://evil.example.test", body: add })).status
        ).toBe(403);
        expect((await send("/api/work/call/add", { cookie, origin: null, body: add })).status).toBe(403);
        expect(calls).toEqual([]);

        expect((await send("/api/work/call/add", { cookie, body: add })).status).toBe(200);
        expect(calls.map((call) => call.method)).toEqual(["add"]);
        // A browser's GET carries no Origin: the event stream opens.
        const abort = new AbortController();
        const stream = await people(
            new Request(`${PUBLIC}/api/work/events`, {
                headers: { cookie: `work_device=${cookie}` },
                signal: abort.signal,
            })
        );
        expect(stream?.headers.get("content-type")).toBe("text/event-stream");
        abort.abort();
    });

    test("a bearer call reaches the door with a person caller and the machine's claims", async () => {
        const token = await tokenOf(dana);
        expect(token).toStartWith("gtwork_");
        const answer = await send("/api/work/call/add", {
            bearer: token,
            origin: null,
            surface: false,
            body: { ...add, caller: AGENT },
        });
        expect(answer.status).toBe(200);
        const caller = personCaller(0);
        expect(caller.admitted.person.handle).toBe("dana");
        expect(caller.admitted.access).toBe("admin");
        expect(caller.claims).toMatchObject({ kind: "agent", harness: "claude", sessionId: "session-1" });
        expect((await send("/api/work/call/list", { bearer: "gtwork_wrong", origin: null, body: list })).status).toBe(
            401
        );
    });

    test("a member is refused the secret route; an admin's secret reaches the door and is never echoed", async () => {
        const query = "connector=tracker&project=WebDoorTest&baseUrl=https%3A%2F%2Ftracker.example.test";
        const path = `/api/work/secret/connector-api-token?${query}`;
        const put = { method: "PUT", origin: null, surface: false, text: SECRET };

        expect((await send(path, put)).status).toBe(401);

        const member = await send(path, { ...put, bearer: await tokenOf(alice) });
        const refused = await member.text();
        expect(refused).not.toContain(SECRET);
        expect(SafeJSON.parse(refused, { strict: true })).toMatchObject({
            ok: false,
            diagnostics: [{ code: "NO_ACCESS" }],
        });
        expect(deposits).toEqual([]);

        const admin = await tokenOf(dana);
        const saved = await send(path, { ...put, bearer: admin });
        const text = await saved.text();
        expect(text).not.toContain(SECRET);
        expect(SafeJSON.parse(text, { strict: true })).toMatchObject({ ok: true, data: { saved: true } });
        expect(deposits).toEqual([
            {
                slot: {
                    kind: "connector-api-token",
                    connector: "tracker",
                    project: "WebDoorTest",
                    baseUrl: "https://tracker.example.test",
                },
                secret: SECRET,
            },
        ]);

        // An empty body keeps the saved token: the deposit saves the slot again and reports no new token.
        const kept = await send(path, { ...put, bearer: admin, text: "" });
        expect(SafeJSON.parse(await kept.text(), { strict: true })).toMatchObject({ ok: true, data: { saved: false } });
        expect(deposits.at(-1)?.secret).toBe("");

        expect((await send(path, { ...put, bearer: admin, text: "x".repeat(8_193) })).status).toBe(413);
        expect((await send(path, { ...put, bearer: admin, method: "POST" })).status).toBe(405);
        expect((await send("/api/work/secret/no-such-kind", { ...put, bearer: admin })).status).toBe(400);
    });

    test("an agent's deposit with an admin's token is refused; a caller header that does not read too", async () => {
        const query = "connector=tracker&project=WebDoorTest&baseUrl=https%3A%2F%2Ftracker.example.test";
        const path = `/api/work/secret/connector-api-token?${query}`;
        const put = { method: "PUT", origin: null, surface: false, text: SECRET, bearer: await tokenOf(dana) };
        const claims = {
            kind: "agent",
            harness: "claude",
            sessionId: "s1",
            sessionTitle: null,
            model: null,
            host: null,
            subagentId: null,
            branch: null,
            commitSha: null,
        };
        const header = (value: string) => ({ ...put, headers: { "x-work-caller": value } });

        const agent = await send(path, header(encodeURIComponent(SafeJSON.stringify(claims))));
        const text = await agent.text();
        expect(text).not.toContain(SECRET);
        expect(SafeJSON.parse(text, { strict: true })).toMatchObject({
            ok: false,
            diagnostics: [{ code: "HUMAN_ONLY" }],
        });
        expect((await send(path, header("not-claims"))).status).toBe(400);
        expect(deposits).toEqual([]);
    });

    test("a sign-in body and a secret stop at their limit while they stream", async () => {
        const admin = await tokenOf(dana);
        const slot = "connector=tracker&project=WebDoorTest&baseUrl=https%3A%2F%2Ftracker.example.test";
        const asks = [
            { path: "/api/work/auth/invite/redeem", method: "POST", token: null },
            { path: `/api/work/secret/connector-api-token?${slot}`, method: "PUT", token: admin },
        ];

        for (const ask of asks) {
            let pulled = 0;
            let cancelled = false;
            const body = new ReadableStream<Uint8Array>({
                pull(controller) {
                    pulled += 1;

                    if (pulled > 200) {
                        controller.close();
                    } else {
                        controller.enqueue(new Uint8Array(4_096).fill(32));
                    }
                },
                cancel() {
                    cancelled = true;
                },
            });
            const response = await people(
                new Request(`${PUBLIC}${ask.path}`, {
                    method: ask.method,
                    headers: {
                        origin: PUBLIC,
                        "x-work-surface": "web",
                        ...(ask.token === null ? {} : { authorization: `Bearer ${ask.token}` }),
                    },
                    body,
                })
            );

            expect(response?.status).toBe(413);
            expect(cancelled).toBe(true);
            expect(pulled).toBeLessThan(20);
        }

        expect(deposits).toEqual([]);
    });

    test("a device link with a malformed address part is refused, not thrown", async () => {
        const bearer = await tokenOf(alice);
        const response = await send("/api/work/auth/mine/device/%E0%A4%A", { method: "DELETE", bearer, origin: null });
        expect(response.status).toBe(404);
    });

    test("an open stream ends when its person is revoked, before it reports another change", async () => {
        const token = await tokenOf(alice);
        const abort = new AbortController();
        const response = await people(
            new Request(`${PUBLIC}/api/work/events`, {
                headers: { authorization: `Bearer ${token}` },
                signal: abort.signal,
            })
        );
        expect(response?.status).toBe(200);
        const reader = response?.body?.getReader();
        const decoder = new TextDecoder();
        const next = async (wanted: string) => {
            const read = reader?.read() ?? Promise.reject(new Error("the events response has no body"));
            return withTimeout(read, 3000, new Error(`no ${wanted} within 3 seconds`));
        };

        try {
            expect(decoder.decode((await next("hello")).value)).toStartWith("event: hello");
            await data(await post("add", { title: "seen while alice has access", type: "task" }));
            feed.check();
            expect(decoder.decode((await next("changed")).value)).toStartWith("event: changed");

            setPerson(db, alice.id, { revoked: true, now: NOW });
            await data(await post("add", { title: "not for alice", type: "task" }));
            feed.check();
            expect((await next("the end of the stream")).done).toBe(true);
        } finally {
            abort.abort();
        }
    });

    test("an open stream says a changed access, which no journal row records", async () => {
        const token = await tokenOf(alice);
        const abort = new AbortController();
        const response = await people(
            new Request(`${PUBLIC}/api/work/events`, {
                headers: { authorization: `Bearer ${token}` },
                signal: abort.signal,
            })
        );
        const reader = response?.body?.getReader();
        const next = async () => {
            const read = reader?.read() ?? Promise.reject(new Error("the events response has no body"));
            return new TextDecoder().decode((await withTimeout(read, 3000, new Error("nothing in 3 seconds"))).value);
        };

        try {
            expect(await next()).toContain('"access":"member"');
            setPerson(db, alice.id, { access: "admin", now: NOW });
            await data(await post("add", { title: "after the promotion", type: "task" }));
            feed.check();
            expect(await next()).toBe('event: access\ndata: {"access":"admin"}\n\n');
        } finally {
            abort.abort();
        }
    });

    test("healthz names no passkey to a client page the server's address does not cover", async () => {
        const entry = peopleEntry({
            db: () => db,
            devices,
            providers: [invite, IDENTITY_PROVIDERS.passkey({ enabled: true, rpName: "Work" }, { devices })],
            clientOrigins: [CLIENT],
            publicUrl: PUBLIC,
            trustProxy: false,
        });
        const handler = createWorkHttpHandler({ entry, door: { call: async (method) => okReply(method, {}) }, feed });
        const ids = async (origin?: string) => {
            const health = await handler(
                new Request(`${PUBLIC}/api/work/healthz`, { headers: origin === undefined ? {} : { origin } })
            );
            const read = z.object({ identity: z.array(z.object({ id: z.string() })) }).parse(await health?.json());
            return read.identity.map((way) => way.id);
        };

        expect(await ids()).toEqual(["invite", "passkey"]);
        expect(await ids(PUBLIC)).toEqual(["invite", "passkey"]);
        expect(await ids(CLIENT)).toEqual(["invite"]);
    });

    test("wrong invite codes keep every pending code valid, and tries without a known address stay bounded", async () => {
        const { code } = invite.codeFor(alice.id);
        const wrong = `${code[0] === "Z" ? "Y" : "Z"}${code.slice(1)}`;

        for (let attempt = 0; attempt < 5; attempt++) {
            expect((await redeem(wrong, "token")).status).toBe(401);
        }

        expect((await redeem(code, "token")).status).toBe(200);

        const statuses: number[] = [];

        // Six tries are spent; the shared budget lets the rest through, then refuses the next one, a right code too.
        for (let tried = 6; tried < UNKNOWN_ADDRESS_CODE_TRIES; tried++) {
            statuses.push((await redeem(wrong, "token")).status);
        }

        expect(new Set(statuses)).toEqual(new Set([401]));
        expect((await redeem(invite.codeFor(dana.id).code, "token")).status).toBe(429);
    });

    test("a revoked person is 401", async () => {
        const token = await tokenOf(alice);
        expect((await send("/api/work/call/list", { bearer: token, origin: null, body: list })).status).toBe(200);
        setPerson(db, alice.id, { revoked: true, now: NOW });
        expect((await send("/api/work/call/list", { bearer: token, origin: null, body: list })).status).toBe(401);
        expect((await redeem(invite.codeFor(alice.id).code, "token")).status).toBe(401);
    });

    /** A request whose body arrives only when the handler reads it, after `during` ran: a right lost mid-upload. */
    async function upload(
        path: string,
        ask: { method?: string; bearer: string; text: string },
        during: () => unknown
    ): Promise<Response> {
        const body = new ReadableStream<Uint8Array>(
            {
                async pull(controller) {
                    await during();
                    controller.enqueue(new TextEncoder().encode(ask.text));
                    controller.close();
                },
            },
            { highWaterMark: 0 }
        );
        const response = await people(
            new Request(`${PUBLIC}${path}`, {
                method: ask.method ?? "POST",
                headers: { authorization: `Bearer ${ask.bearer}`, "x-work-surface": "web" },
                body,
            })
        );

        if (response === null) {
            throw new Error("the handler did not take the path");
        }

        return response;
    }

    const json = (value: unknown) => SafeJSON.stringify(value, { strict: true }) ?? "";

    test("a person revoked while their body uploads writes, attaches and saves nothing", async () => {
        const asks = [
            { path: "/api/work/call/add", method: "POST", text: json(add) },
            { path: "/api/work/attach/w_abcd1234?name=a.txt", method: "POST", text: "file" },
            {
                path: "/api/work/secret/connector-api-token?connector=tracker&project=Example&baseUrl=https%3A%2F%2Ftracker.example.test",
                method: "PUT",
                text: SECRET,
            },
        ];

        for (const { path, method, text } of asks) {
            const bearer = await tokenOf(dana);
            const other = setPerson(db, alice.id, { access: "admin", now: NOW });
            expect(other).not.toBeNull();
            const response = await upload(path, { method, bearer, text }, () =>
                setPerson(db, dana.id, { revoked: true, now: NOW })
            );
            expect(response.status).toBe(401);
            setPerson(db, dana.id, { revoked: false, now: NOW });
        }

        expect(calls).toEqual([]);
        expect(deposits).toEqual([]);
    });

    test("an admin demoted while the body uploads makes no invite and saves no secret", async () => {
        const bearer = await tokenOf(dana);
        setPerson(db, alice.id, { access: "admin", now: NOW });
        const demote = () => setPerson(db, dana.id, { access: "member", now: NOW });

        const invited = await upload(
            "/api/work/auth/codes",
            { bearer, text: json({ kind: "invite", person: alice.id }) },
            demote
        );
        expect(invited.status).toBe(403);

        setPerson(db, dana.id, { access: "admin", now: NOW });
        await upload(
            "/api/work/secret/connector-api-token?connector=tracker&project=Example&baseUrl=https%3A%2F%2Ftracker.example.test",
            { method: "PUT", bearer, text: SECRET },
            demote
        );
        expect(deposits).toEqual([]);
    });

    test("a device revoked while its passkey registers links nothing", async () => {
        const bearer = await tokenOf(dana);
        const [device] = await devices.list();
        const response = await upload("/api/work/auth/passkey/register/verify", { bearer, text: "{}" }, () =>
            devices.revoke(device.id)
        );

        expect(response.status).toBe(401);
        expect(findLink(db, { provider: "passkey", subject: "cred-1" })).toBeNull();
    });

    test("a device revoked while the list is read removes no other device", async () => {
        const bearer = await tokenOf(dana);
        await tokenOf(dana);
        const [own, other] = await devices.list();
        const list = devices.list.bind(devices);
        const spy = spyOn(devices, "list").mockImplementation(async () => {
            await devices.revoke(own.id);
            return list();
        });
        const response = await send(`/api/work/auth/mine/device/${other.id}`, {
            method: "DELETE",
            bearer,
            origin: null,
        });
        spy.mockRestore();

        expect(response.status).toBe(401);
        expect((await devices.list()).map((paired) => paired.id)).toEqual([other.id]);
    });

    test("the query cannot replace the kind of the secret slot's path", async () => {
        const bearer = await tokenOf(dana);
        const response = await send(
            "/api/work/secret/no-such-kind?kind=connector-api-token&connector=tracker&project=Example&baseUrl=https%3A%2F%2Ftracker.example.test",
            { method: "PUT", bearer, origin: null, text: SECRET }
        );

        expect(response.status).toBe(400);
        expect(deposits).toEqual([]);
    });

    test("an admin makes an invite, a member may not, and anyone makes a code for one more own device", async () => {
        const cookie = await cookieFor(dana);
        const made = await send("/api/work/auth/codes", { cookie, body: { kind: "invite", person: alice.id } });
        expect(made.status).toBe(200);
        const code = z.object({ code: z.string(), expiresTs: z.string() }).parse(await made.json()).code;
        const joined = await redeem(code, "token");
        expect(await joined.json()).toMatchObject({ person: { handle: "alice" }, access: "member" });

        const member = await tokenOf(alice);
        const refused = await send("/api/work/auth/codes", {
            bearer: member,
            origin: null,
            body: { kind: "invite", person: dana.id },
        });
        expect(refused.status).toBe(403);
        const own = await send("/api/work/auth/codes", { bearer: member, origin: null, body: { kind: "device" } });
        const second = z.object({ code: z.string() }).parse(await own.json()).code;
        expect(await (await redeem(second, "token")).json()).toMatchObject({ person: { handle: "alice" } });

        expect((await send("/api/work/auth/codes", { cookie, surface: false, body: { kind: "device" } })).status).toBe(
            403
        );
        expect((await send("/api/work/auth/codes", { body: { kind: "device" } })).status).toBe(401);
    });

    test("the link rule: a fresh proof links to the session's person, a later proof signs in by the link", async () => {
        const register = "/api/work/auth/passkey/register/verify";
        const login = "/api/work/auth/passkey/login/verify";
        const orphan = await send(register, { body: {} });
        expect(orphan.status).toBe(401);
        expect(await errorOf(orphan)).toBe("NOT_LINKED");

        const cookie = await cookieFor(dana);
        const linked = await send(register, { cookie, body: {} });
        expect(await linked.json()).toMatchObject({ linked: { provider: "passkey" }, person: { handle: "dana" } });
        expect(cookieOf(linked)).toBe("");
        expect(findLink(db, { provider: "passkey", subject: "cred-1" })?.person).toBe(dana.id);
        expect((await send(register, { cookie, body: {} })).status).toBe(409);

        const signedIn = await send(login, { body: { id: "cred-1", deviceName: "phone" } });
        expect(signedIn.status).toBe(200);
        expect(cookieOf(signedIn)).toStartWith("gtwork_");
        const link = findLink(db, { provider: "passkey", subject: "cred-1" });
        expect(link?.data).toEqual({ counter: 2 });
        expect(link?.lastUsedTs).not.toBeNull();
        expect((await devices.list()).map((device) => device.name)).toContain("phone");

        const unknown = await send(login, { body: { id: "cred-x" } });
        expect(await errorOf(unknown)).toBe("NOT_LINKED");
        expect((await send(login, { surface: false, body: { id: "cred-1" } })).status).toBe(403);
        expect((await send(login, { origin: "https://evil.example.test", body: { id: "cred-1" } })).status).toBe(403);
    });

    test("mine lists my devices and links; leaving revokes this device and clears the cookie", async () => {
        const cookie = await cookieFor(dana);
        await tokenOf(alice);
        const mine = await send("/api/work/auth/mine", { method: "GET", cookie, origin: null, surface: false });
        const listed = z
            .object({
                devices: z.array(z.object({ name: z.string(), current: z.boolean() })),
                links: z.array(z.unknown()),
            })
            .parse(await mine.json());
        expect(listed.devices.map((device) => [device.name, device.current])).toEqual([["laptop", true]]);
        expect(listed.links).toEqual([]);

        const left = await send("/api/work/auth/session", { method: "DELETE", cookie });
        expect(await left.json()).toEqual({ left: true });
        expect(left.headers.get("set-cookie")).toContain("Max-Age=0");
        expect((await send("/api/work/auth/mine", { method: "GET", cookie, origin: null })).status).toBe(401);
    });

    test("a listed client origin gets CORS answers; another origin gets none", async () => {
        const preflight = await send("/api/work/call/add", { method: "OPTIONS", origin: CLIENT, surface: false });
        expect(preflight.status).toBe(204);
        expect(preflight.headers.get("access-control-allow-origin")).toBe(CLIENT);
        expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");
        expect(
            (await send("/api/work/call/add", { method: "OPTIONS", origin: "https://evil.example.test" })).status
        ).toBe(405);

        const health = await send("/api/work/healthz", { method: "GET", origin: CLIENT });
        expect(health.headers.get("access-control-allow-origin")).toBe(CLIENT);
        const cookie = await cookieFor(dana);
        expect((await send("/api/work/call/add", { cookie, origin: CLIENT, body: add })).status).toBe(200);
    });
});
