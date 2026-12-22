import { afterEach, describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import { WorkCallError, WorkOfflineError, workServerClient } from "./client";
import { WORK_ROUTES } from "./routes";

interface Seen {
    method: string;
    path: string;
    search: string;
    headers: Headers;
    body: string;
}

const servers: { stop: (closeActive?: boolean) => void }[] = [];

afterEach(() => {
    for (const server of servers.splice(0)) {
        server.stop(true);
    }
});

function okReply(verb: string, data: unknown): Response {
    return Response.json({ v: 1, verb, ok: true, data, diagnostics: [], next: [] });
}

function stub(answer: (request: Request, seen: Seen) => Response | Promise<Response>): { base: string; seen: Seen[] } {
    const seen: Seen[] = [];
    const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
            const url = new URL(request.url);
            const row: Seen = {
                method: request.method,
                path: url.pathname,
                search: url.search,
                headers: request.headers,
                body: await request.text(),
            };
            seen.push(row);
            return answer(request, row);
        },
    });
    servers.push(server);
    return { base: `http://127.0.0.1:${server.port}`, seen };
}

describe("workServerClient", () => {
    test("a call posts its params, extras and claims to the call route and returns the reply", async () => {
        const { base, seen } = stub(() => okReply("list", { items: [] }));
        const client = workServerClient({ base: `${base}/`, auth: { kind: "bearer", token: async () => "t-1" } });

        const reply = await client.call("list", { project: "demo" }, { call: { project: "demo" } });

        expect(reply).toMatchObject({ ok: true, data: { items: [] } });
        expect(seen).toHaveLength(1);
        expect(seen[0].method).toBe("POST");
        expect(seen[0].path).toBe(WORK_ROUTES.call.path("list"));
        expect(seen[0].headers.get("authorization")).toBe("Bearer t-1");
        expect(SafeJSON.parse(seen[0].body, { strict: true })).toEqual({
            params: { project: "demo" },
            call: { project: "demo" },
        });
    });

    test("a page's call carries the surface header and no bearer token", async () => {
        const { base, seen } = stub(() => okReply("list", {}));
        await workServerClient({ base, auth: { kind: "cookie" } }).call("list", {});

        expect(seen[0].headers.get("x-work-surface")).toBe("web");
        expect(seen[0].headers.get("authorization")).toBeNull();
    });

    test("a 401 is a WorkCallError with NOT_SIGNED_IN", async () => {
        const { base } = stub(() => Response.json({ error: "token", message: "No device." }, { status: 401 }));
        const error = await workServerClient({ base, auth: { kind: "none" } })
            .call("list", {})
            .catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(WorkCallError);
        expect(error).toMatchObject({ status: 401, diagnostics: [{ code: "NOT_SIGNED_IN", message: "No device." }] });
    });

    test("another refusal keeps the door's own code", async () => {
        const { base } = stub(() => Response.json({ error: "surface", message: "No." }, { status: 403 }));
        const error = await workServerClient({ base, auth: { kind: "none" } })
            .call("add", {}, { call: { request: "r-1" } })
            .catch((caught: unknown) => caught);

        expect(error).toMatchObject({ status: 403, diagnostics: [{ code: "surface" }] });
    });

    test("no answer is a WorkOfflineError, and a read is not sent again", async () => {
        const { base } = stub(() => okReply("list", {}));
        servers.splice(0).forEach((server) => {
            server.stop(true);
        });
        let attempts = 0;
        const counting = Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                attempts += 1;
                return fetch(input, init);
            },
            { preconnect: fetch.preconnect }
        );

        const error = await workServerClient({ base, auth: { kind: "none" }, fetch: counting })
            .call("list", {})
            .catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(WorkOfflineError);
        expect(error).toMatchObject({ kind: "read", method: "list" });
        expect(attempts).toBe(1);
    });

    test("a write with no answer is sent once more with the same request id", async () => {
        const { base, seen } = stub(() => okReply("add", { ref: "w_1" }));
        const bodies: string[] = [];
        const flaky = Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                bodies.push(String(init?.body));

                if (bodies.length === 1) {
                    throw new TypeError("fetch failed");
                }

                return fetch(input, init);
            },
            { preconnect: fetch.preconnect }
        );

        const reply = await workServerClient({ base, auth: { kind: "none" }, fetch: flaky }).call(
            "add",
            { title: "x" },
            { call: { request: "req-7" } }
        );

        expect(reply.ok).toBe(true);
        expect(bodies).toHaveLength(2);
        expect(bodies[1]).toBe(bodies[0]);
        expect(seen).toHaveLength(1);
        expect(SafeJSON.parse(seen[0].body, { strict: true })).toMatchObject({ call: { request: "req-7" } });
    });

    test("a body that breaks after the headers is no answer: a write is sent again, a read is a WorkOfflineError", async () => {
        const broken = (): Response =>
            new Response(
                new ReadableStream({
                    pull(controller) {
                        controller.error(new TypeError("the connection closed"));
                    },
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            );
        let attempts = 0;
        const halfway = Object.assign(
            async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
                attempts += 1;
                return attempts === 1 ? broken() : okReply("add", { ref: "w_2" });
            },
            { preconnect: fetch.preconnect }
        );

        const reply = await workServerClient({
            base: "http://127.0.0.1:9",
            auth: { kind: "none" },
            fetch: halfway,
        }).call("add", {}, { call: { request: "req-9" } });

        expect(reply.ok).toBe(true);
        expect(attempts).toBe(2);

        const alwaysBroken = Object.assign(async (): Promise<Response> => broken(), { preconnect: fetch.preconnect });
        const error = await workServerClient({
            base: "http://127.0.0.1:9",
            auth: { kind: "none" },
            fetch: alwaysBroken,
        })
            .call("list", {})
            .catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(WorkOfflineError);
        expect(error).toMatchObject({ kind: "read", method: "list" });
    });

    test("a write that gets no answer twice is a WorkOfflineError of kind write", async () => {
        let attempts = 0;
        const dead = Object.assign(
            async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => {
                attempts += 1;
                throw new TypeError("fetch failed");
            },
            { preconnect: fetch.preconnect }
        );

        const error = await workServerClient({ base: "http://127.0.0.1:9", auth: { kind: "none" }, fetch: dead })
            .call("add", {}, { call: { request: "req-8" } })
            .catch((caught: unknown) => caught);

        expect(error).toMatchObject({ name: "WorkOfflineError", kind: "write" });
        expect(attempts).toBe(2);
    });

    test("a deposit puts the secret as the text body and the slot in the query", async () => {
        const { base, seen } = stub(() => okReply("deposit", { slot: "connector-api-token", saved: true }));
        const slot = {
            kind: "connector-api-token" as const,
            connector: "tracker",
            project: "demo",
            baseUrl: "https://tracker.example.com",
        };

        const reply = await workServerClient({ base, auth: { kind: "none" } }).deposit(slot, "s3cret");

        expect(reply).toMatchObject({ ok: true, data: { slot: "connector-api-token", saved: true } });
        expect(seen[0].method).toBe("PUT");
        expect(seen[0].path).toBe(WORK_ROUTES.secret.path("connector-api-token"));
        expect(seen[0].body).toBe("s3cret");
        expect(new URLSearchParams(seen[0].search).get("baseUrl")).toBe("https://tracker.example.com");
        expect(seen[0].search).not.toContain("s3cret");
    });

    test("healthz of a server of today gets the loopback defaults", async () => {
        const { base } = stub(() => Response.json({ ok: true, seq: 4 }));
        const health = await workServerClient({ base, auth: { kind: "none" } }).healthz();

        expect(health).toEqual({ ok: true, seq: 4, api: 1, entry: "loopback", identity: [] });
    });

    test("a page that is not a reply is refused, not passed on", async () => {
        const { base } = stub(() => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
        const error = await workServerClient({ base, auth: { kind: "none" } })
            .call("list", {})
            .catch((caught: unknown) => caught);

        expect(error).toMatchObject({ name: "WorkCallError", diagnostics: [{ code: "not-json" }] });
    });

    test("codes and the urls come from the route list", async () => {
        const { base, seen } = stub(() => Response.json({ code: "ABCD-1234", expiresTs: "2026-12-17T10:00:00Z" }));
        const client = workServerClient({ base, auth: { kind: "cookie" } });

        expect(await client.codes({ kind: "invite", person: "p_dana0001" })).toEqual({
            code: "ABCD-1234",
            expiresTs: "2026-12-17T10:00:00Z",
        });
        expect(seen[0].path).toBe(WORK_ROUTES.codes.path);
        expect(client.eventsUrl()).toBe(`${base}/api/work/events`);
        expect(client.attachmentUrl("w_abc", "a b.png")).toBe(`${base}/api/work/attachment/w_abc/a%20b.png`);
    });

    test("an auth step of two parts keeps its slash; each part is encoded on its own", async () => {
        const { base, seen } = stub(() => Response.json({ challenge: "c-1" }));
        const client = workServerClient({ base, auth: { kind: "cookie" } });

        expect(await client.auth<unknown>("passkey", "register/options", {})).toEqual({ challenge: "c-1" });
        expect(seen[0].method).toBe("POST");
        expect(seen[0].path).toBe("/api/work/auth/passkey/register/options");
        expect(seen[0].headers.get("x-work-surface")).toBe("web");
        expect(WORK_ROUTES.auth.path("a b", "c?d/e")).toBe("/api/work/auth/a%20b/c%3Fd/e");
    });

    test("mine reads the signed-in person; a 401 is NOT_SIGNED_IN; another shape is refused", async () => {
        const mine = {
            person: { id: "p_dana0001", handle: "dana", name: "Dana" },
            access: "admin" as const,
            devices: [
                {
                    id: "d1",
                    name: "Chrome on macOS",
                    createdAt: "2026-12-17T10:00:00Z",
                    lastUsedAt: null,
                    current: true,
                },
            ],
            links: [
                {
                    provider: "passkey",
                    subject: "cred-1",
                    label: "Desk key",
                    createdTs: "2026-12-17T10:00:00Z",
                    lastUsedTs: null,
                },
            ],
        };
        let answer: Response = Response.json(mine);
        const { base, seen } = stub(() => answer);
        const client = workServerClient({ base, auth: { kind: "cookie" } });

        expect(await client.mine()).toEqual(mine);
        expect(seen[0]).toMatchObject({ method: "GET", path: WORK_ROUTES.mine.path });

        answer = Response.json(
            { error: "NOT_SIGNED_IN", message: "Not signed in to this work server." },
            { status: 401 }
        );
        expect(await client.mine().catch((caught: unknown) => caught)).toMatchObject({
            name: "WorkCallError",
            status: 401,
            diagnostics: [{ code: "NOT_SIGNED_IN" }],
        });

        answer = Response.json({ person: "dana" });
        expect(await client.mine().catch((caught: unknown) => caught)).toMatchObject({
            diagnostics: [{ code: "not-a-reply" }],
        });
    });

    test("removeMine deletes one device or link by its encoded kind and id", async () => {
        const { base, seen } = stub(() => Response.json({ removed: true }));
        const client = workServerClient({ base, auth: { kind: "cookie" } });

        expect(await client.removeMine("passkey", "cred/1")).toEqual({ removed: true });
        expect(seen[0].method).toBe("DELETE");
        expect(seen[0].path).toBe("/api/work/auth/mine/passkey/cred%2F1");
        expect(seen[0].headers.get("x-work-surface")).toBe("web");
    });
});
