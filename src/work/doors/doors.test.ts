import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import * as security from "@genesiscz/utils/security";
import type { WorkDoorCall } from "@genesiscz/utils/work/door";
import { actorHere } from "../adapters/actor";
import { cliDoorFor } from "../commands/emit";
import { runMethod } from "../commands/register";
import { joinStore, leaveStore, listFormatter, listStores, useStore } from "../commands/store";
import { emptyStores, loadStores, storesPath, storeTokenPath, updateStores } from "../lib/stores";
import { todayWork } from "../lib/today";
import { callWorkDoor, depositWorkDoor, movedStore, routeHere } from "./index";
import { remoteDoor } from "./remote";
import { routeOf } from "./route";

const URL_WORK = "https://work.example.com";
const TOKEN = "gtwork_dana-device-token";
const PROJECT = "Bound";
/** A click in the hub: the owner, with no session of the test's own environment. */
const HUB: WorkDoorCall = { caller: { kind: "surface", project: PROJECT, surface: "hub" } };
const ref = { type: "secure" as const, path: storeTokenPath("team", "join-1") };
const entry = { url: URL_WORK, token: ref, device: "d1", person: "dana", joinedTs: "2026-12-29T10:00:00.000Z" };

interface Sent {
    method: string;
    url: string;
    authorization: string | null;
    body: string;
    caller: string | null;
}

const sent: Sent[] = [];
const restore: (() => void)[] = [];

/** The server: every request is kept; `failures` requests get no answer first. */
function fakeServer(answer: (request: Sent) => unknown, failures = 0): void {
    let left = failures;
    const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const headers = new Headers(init?.headers);
        const request = {
            method: init?.method ?? "GET",
            url: String(input),
            authorization: headers.get("authorization"),
            body: typeof init?.body === "string" ? init.body : "",
            caller: headers.get("x-work-caller"),
        };
        sent.push(request);

        if (left > 0) {
            left -= 1;
            throw new Error("connection refused");
        }

        return Response.json(answer(request));
    };
    const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(fake, { preconnect: fetch.preconnect }));
    restore.push(() => spy.mockRestore());
}

const okAnswer = (data: unknown = {}) => ({ v: 1, verb: "add", ok: true, data, diagnostics: [], next: [] });
const codes = (reply: { diagnostics: { code: string }[] }): string[] => reply.diagnostics.map((d) => d.code);
const bodyOf = (request: Sent | undefined) => SafeJSON.parse(request?.body ?? "{}", { strict: true });

beforeAll(async () => {
    const masterKey = randomBytes(32);
    security._setMasterKeyProvidersForTest([
        {
            id: "keychain",
            available: async () => true,
            get: async () => masterKey,
            getSync: () => masterKey,
            set: async () => {},
        },
    ]);
    security._resetSecretsForTest();
});

afterEach(() => {
    for (const undo of restore.splice(0)) {
        undo();
    }

    sent.length = 0;
});

afterAll(() => {
    security._resetMasterKeyProviders();
    security._resetSecretsForTest();
});

test("a caller that says nothing about itself is an agent when one stands behind its process", () => {
    const kind = (behind: object | null) => actorHere({ model: false, behind: () => behind }).actor.kind;

    expect([kind({ agent: "claude" }), kind(null)]).toEqual(["agent", "owner"]);
});

describe("routeOf", () => {
    const file = { ...emptyStores(), stores: { team: entry }, projects: { [PROJECT]: { store: "team" } } };

    test("an unbound project is local; a bound one goes to its server; the flag wins", () => {
        expect(routeOf({ project: "Other" }, file)).toEqual({ kind: "local" });
        expect(routeOf({ project: PROJECT }, file)).toEqual({
            kind: "server",
            name: "team",
            url: URL_WORK,
            token: ref,
        });
        expect(routeOf({ project: PROJECT, store: "local" }, file)).toEqual({ kind: "local" });
        expect(routeOf({ project: "Other", store: "team" }, file).kind).toBe("server");
    });

    test("a name the file does not hold is never local", () => {
        expect(routeOf({ project: "Other", store: "gone" }, file).kind).toBe("broken");
        expect(routeOf({ project: PROJECT }, { ...file, stores: {} }).kind).toBe("broken");
        expect(routeOf({ project: "Other", store: "constructor" }, file).kind).toBe("broken");
    });
});

describe("callWorkDoor", () => {
    test("with no stores.json the call is local and the vault is never read", async () => {
        const spy = spyOn(security, "secrets").mockImplementation(async () => {
            throw new Error("the vault was read");
        });
        restore.push(() => spy.mockRestore());
        fakeServer(() => okAnswer());

        expect(existsSync(storesPath())).toBe(false);
        expect((await callWorkDoor("list", {}, HUB)).ok).toBe(true);
        expect(spy).not.toHaveBeenCalled();
        expect(sent).toEqual([]);
    });

    test("a bound project posts to its server with the token, the claims and one request id", async () => {
        await (await security.secrets()).set(ref.path, TOKEN);
        await updateStores((file) => {
            file.stores.team = entry;
            file.projects[PROJECT] = { store: "team" };
        });
        fakeServer(() => okAnswer({ id: "w_remote" }), 1);

        const reply = await callWorkDoor("add", { title: "remote item" }, HUB);

        expect(reply).toMatchObject({ ok: true, data: { id: "w_remote" } });
        // The first attempt got no answer; the retry carries the same body, so the server writes once.
        expect(sent.length).toBe(2);
        expect(sent[1]?.body).toBe(sent[0]?.body ?? "");
        expect(sent[1]).toMatchObject({
            method: "POST",
            url: `${URL_WORK}/api/work/call/add`,
            authorization: `Bearer ${TOKEN}`,
        });
        expect(bodyOf(sent[1])).toMatchObject({
            params: { title: "remote item" },
            caller: { kind: "owner", harness: "hub", sessionId: null },
            call: { project: PROJECT, request: expect.any(String) },
        });
    });

    test("an unknown and an unbound store are refused, and nothing is sent", async () => {
        fakeServer(() => okAnswer());

        expect(codes(await callWorkDoor("add", { title: "x" }, { ...HUB, store: "nowhere" }))).toEqual([
            "STORE_UNKNOWN",
        ]);
        await updateStores((file) => {
            file.projects.Lost = { store: "gone" };
        });
        expect(codes(await callWorkDoor("add", { title: "x", project: "Lost" }, HUB))).toEqual(["STORE_UNBOUND"]);
        expect(sent).toEqual([]);
    });

    test("a person's deposit says who sends it, and the secret is the body alone", async () => {
        fakeServer(() => okAnswer({ slot: "connector-api-token", saved: true }));
        const slot = {
            kind: "connector-api-token" as const,
            connector: "tracker",
            project: PROJECT,
            baseUrl: "https://tracker.example",
        };
        expect((await depositWorkDoor(slot, "dana-secret", HUB)).ok).toBe(true);
        expect(sent[0]).toMatchObject({ method: "PUT", body: "dana-secret" });
        expect(decodeURIComponent(sent[0]?.caller ?? "")).toContain('"kind":"owner"');
    });

    test("an agent saves no secret on a server store", async () => {
        fakeServer(() => okAnswer());
        const slot = {
            kind: "connector-api-token" as const,
            connector: "tracker",
            project: PROJECT,
            baseUrl: "https://tracker.example",
        };

        await env.testing.withOverrides({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "test-session" }, async () => {
            expect(codes(await depositWorkDoor(slot, "dana-secret"))).toEqual(["HUMAN_ONLY"]);
        });
        expect(sent).toEqual([]);
    });

    test("a stores.json that does not read refuses every call but --store local", async () => {
        const good = readFileSync(storesPath(), "utf8");
        writeFileSync(storesPath(), "{ not json");
        restore.push(() => writeFileSync(storesPath(), good));

        expect(codes(await callWorkDoor("list", {}, HUB))).toEqual(["STORES_BROKEN"]);
        expect((await callWorkDoor("list", {}, { ...HUB, store: "local" })).ok).toBe(true);
    });
});

describe("the morning brief", () => {
    const critical = (ref: string, project: string) => ({
        ref,
        title: `Item ${ref}`,
        project,
        state: "open",
        severity: "critical",
    });

    test("counts the items of a server store, and not this Mac's old rows of a bound project", async () => {
        await (await security.secrets()).set(ref.path, TOKEN);
        const project = "BriefBound";
        await callWorkDoor(
            "add",
            { title: "left over", type: "task", severity: "critical" },
            { caller: { kind: "surface", project, surface: "hub" } }
        );
        await updateStores((file) => {
            file.stores.team = entry;
            file.projects[project] = { store: "team" };
        });
        fakeServer(() => okAnswer([critical("w_remote01", project)]));

        try {
            const brief = await todayWork(new Date());

            expect(brief.warnings.filter((line) => line.includes("team"))).toEqual([]);
            expect(brief.due.map((line) => line.ref)).toContain("w_remote01");
            expect(brief.due.map((line) => line.title)).not.toContain("left over");
            expect(bodyOf(sent[0]).params.projects).toContain(project);

            for (const undo of restore.splice(0)) {
                undo();
            }

            fakeServer(() => okAnswer(), 100);
            const without = await todayWork(new Date());
            expect(without.warnings).toContainEqual(expect.stringContaining("the store team did not answer"));
        } finally {
            await updateStores((file) => {
                delete file.projects[project];
            });
        }
    });
});

describe("a call that names projects", () => {
    /** A click in the hub from a folder whose project is bound to nothing. */
    const UNBOUND: WorkDoorCall = { caller: { kind: "surface", project: "Folder", surface: "hub" } };

    test("projects, a tag scope and a batch call route as project does", async () => {
        fakeServer(() => okAnswer());

        await callWorkDoor("facets", { projects: [PROJECT] }, UNBOUND);
        await callWorkDoor("tagSet", { name: "ui", scope: PROJECT }, UNBOUND);
        await callWorkDoor(
            "batch",
            {
                calls: [
                    { method: "add", params: { title: "a", project: PROJECT } },
                    { method: "comment", params: { ref: "$1", text: "b" } },
                ],
            },
            UNBOUND
        );

        expect(sent.map((request) => request.url.split("/").at(-1))).toEqual(["facets", "tagSet", "batch"]);
    });

    test("projects of different stores are refused, and nothing is sent", async () => {
        fakeServer(() => okAnswer());

        expect(codes(await callWorkDoor("facets", { projects: [PROJECT, "Folder"] }, UNBOUND))).toEqual([
            "STORE_MIXED",
        ]);
        const calls = [
            { method: "add", params: { title: "a", project: PROJECT } },
            { method: "add", params: { title: "b" } },
        ];
        expect(codes(await callWorkDoor("batch", { calls }, UNBOUND))).toEqual(["STORE_MIXED"]);
        expect(sent).toEqual([]);
    });

    test("a $n is a reference only in a reference param", async () => {
        fakeServer(() => okAnswer());
        const calls = [
            { method: "tagSet", params: { name: "ui", scope: PROJECT } },
            { method: "add", params: { title: "$1", type: "task" } },
        ];

        expect(codes(await callWorkDoor("batch", { calls }, UNBOUND))).toEqual(["STORE_MIXED"]);
        expect(sent).toEqual([]);
    });

    test("all switches the projects filter off, so the folder decides the store", async () => {
        fakeServer(() => okAnswer());

        await callWorkDoor("facets", { projects: [PROJECT, "Folder"], all: true }, UNBOUND);
        await callWorkDoor("outline", { projects: [PROJECT], all: true }, UNBOUND);

        expect(sent).toEqual([]);
    });

    test("a finish on a store that is not joined is refused before the close check and the proof", async () => {
        const printed: string[] = [];
        const print = spyOn(out, "print").mockImplementation((text) => {
            printed.push(String(text));
        });
        const exitCode = process.exitCode;
        restore.push(() => {
            print.mockRestore();
            process.exitCode = exitCode ?? 0;
        });

        await runMethod("finish", { ref: "w_a" }, { store: "nowhere", runCheck: true, json: true });

        expect(printed.join("")).toContain("STORE_UNKNOWN");
    });

    test("a command that waited is refused when its project moved to another store", async () => {
        const ask = { project: "Moving" };
        const before = routeHere(ask);
        expect(movedStore("connector api", before, ask)).toBeUndefined();

        await updateStores((file) => {
            file.projects.Moving = { store: "team" };
        });

        expect(movedStore("connector api", before, ask)).toMatchObject({
            ok: false,
            diagnostics: [{ code: "STORE_CHANGED" }],
        });
    });

    test("an offline deposit asks for no request id", async () => {
        fakeServer(() => ({}), 5);
        const slot = {
            kind: "connector-api-token" as const,
            connector: "tracker",
            project: PROJECT,
            baseUrl: "https://tracker.example",
        };

        const reply = await depositWorkDoor(slot, "dana-secret", HUB);

        expect(codes(reply)).toEqual(["STORE_OFFLINE"]);
        expect(reply.diagnostics[0]?.message).toContain("saving the same one again is safe");
        expect(reply.diagnostics[0]?.message).not.toContain("--request-id");
    });

    test("a next action keeps the store the command was given", () => {
        const call = { method: "show", params: { ref: "w_a" } };

        expect(cliDoorFor("team").commandOf(call)).toEndWith(" --store team");
        expect(cliDoorFor(undefined).commandOf(call)).not.toContain("--store");
    });
});

describe("tools work store", () => {
    const redeemed = (token: string) => ({
        person: { id: "p_alice000", handle: "alice", name: "Alice" },
        access: "member",
        device: "d3",
        token,
    });

    test("two joins of one name redeem one code", async () => {
        fakeServer((request) => (request.url.endsWith("/redeem") ? redeemed("gtwork_alice-twice-token") : {}));

        const replies = await Promise.all([
            joinStore({ url: URL_WORK, name: "twice", code: "AAAA1111" }),
            joinStore({ url: URL_WORK, name: "twice", code: "BBBB2222" }),
        ]);

        expect(replies.map((reply) => reply.ok).sort()).toEqual([false, true]);
        expect(replies.flatMap(codes)).toEqual(["STORE_EXISTS"]);
        expect(sent.filter((request) => request.url.endsWith("/redeem")).length).toBe(1);
        expect((await leaveStore("twice")).ok).toBe(true);
    });

    test("a join that cannot be saved or ended says the device may stay", async () => {
        const good = readFileSync(storesPath(), "utf8");
        restore.push(() => writeFileSync(storesPath(), good));
        fakeServer((request) => {
            if (!request.url.endsWith("/redeem")) {
                throw new Error("connection refused");
            }

            writeFileSync(storesPath(), "{ not json");
            return redeemed("gtwork_alice-lost-token");
        });

        const reply = await joinStore({ url: URL_WORK, name: "lost", code: "CCCC3333" });

        expect(codes(reply)).toEqual(["NOT_SAVED"]);
        expect(reply.diagnostics[0]?.message).toContain("remove it there under Account");
        expect(reply.diagnostics[0]?.message).not.toContain("undone");
        expect((await (await security.secrets()).list("work/stores/lost")).length).toBe(0);
    });

    test("the list claims every project is local only with no binding left", () => {
        const unbound = [{ project: "Side", store: "side" }];

        const ctx = { tty: false, width: 120 };

        expect(listFormatter.text({ stores: [], unbound: [] }, ctx)).toEqual([
            "no joined store; every project is local",
        ]);
        expect(listFormatter.text({ stores: [], unbound }, ctx)).not.toContain(
            "no joined store; every project is local"
        );
    });

    test("join keeps the token in the vault only; leave ends the device and keeps the binding", async () => {
        const token = "gtwork_alice-joined-token";
        fakeServer((request) =>
            request.url.endsWith("/redeem")
                ? {
                      person: { id: "p_alice000", handle: "alice", name: "Alice" },
                      access: "member",
                      device: "d2",
                      token,
                  }
                : {}
        );

        const joined = await joinStore({ url: `${URL_WORK}/`, name: "side", code: "ABCD1234" });

        expect(joined).toMatchObject({ ok: true, data: { name: "side", person: "alice", access: "member" } });
        expect(bodyOf(sent[0])).toMatchObject({ code: "ABCD1234", keep: "token" });
        expect(readFileSync(storesPath(), "utf8")).not.toContain(token);
        const saved = loadStores();
        const path = saved.kind === "ok" ? (saved.file.stores.side?.token.path ?? "") : "";
        expect(await (await security.secrets()).get(path)).toBe(token);
        expect(await useStore({ name: "side", project: "Side" })).toMatchObject({ ok: true });
        expect(listStores()).toMatchObject({ ok: true });

        expect(await leaveStore("side")).toMatchObject({ ok: true, data: { revoked: true, projects: ["Side"] } });
        expect(sent.at(-1)).toMatchObject({ method: "DELETE", authorization: `Bearer ${token}` });
        expect(await (await security.secrets()).has(path)).toBe(false);
        const loaded = loadStores();
        expect(loaded.kind === "ok" && loaded.file.projects.Side).toEqual({ store: "side" });
    });

    test("a call routed before a leave and a new join of the name sends no token of the new server", async () => {
        const newToken = "gtwork_alice-new-server-token";
        fakeServer((request) =>
            request.url.endsWith("/redeem")
                ? redeemed(request.url.startsWith(URL_WORK) ? "gtwork_alice-old-server-token" : newToken)
                : okAnswer()
        );
        expect((await joinStore({ url: URL_WORK, name: "moved", code: "DDDD4444" })).ok).toBe(true);
        const before = routeHere({ store: "moved", project: "Folder" });

        if (before.kind !== "server") {
            throw new Error(`not a server route: ${before.kind}`);
        }

        await leaveStore("moved");
        await joinStore({ url: "https://other.example.com", name: "moved", code: "EEEE5555" });
        sent.length = 0;

        const reply = await remoteDoor(before).call("list", {}, HUB);

        expect(codes(reply)).toEqual(["STORE_TOKEN"]);
        expect(sent).toEqual([]);
        await leaveStore("moved");
    });

    test("a plain http address of another machine gets no code", async () => {
        fakeServer(() => ({}));

        expect(codes(await joinStore({ url: "http://work.example.com", name: "open", code: "ABCD1234" }))).toEqual([
            "BAD_ADDRESS",
        ]);
        expect(sent).toEqual([]);
    });
});
