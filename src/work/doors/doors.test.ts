import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { Reply } from "@genesiscz/utils/output/reply";
import * as security from "@genesiscz/utils/security";
import { type WorkMethodName, workMethods } from "@genesiscz/utils/work/api";
import type { ChangesResult } from "@genesiscz/utils/work/changes";
import type { WorkDoorCall } from "@genesiscz/utils/work/door";
import { workFormatters } from "@genesiscz/utils/work/formatters";
import { storeCursor } from "@genesiscz/utils/work/store-cursor";
import { cliDoorFor } from "../commands/emit";
import { runMethod } from "../commands/register";
import { joinStore, leaveStore, listFormatter, listStores, useStore } from "../commands/store";
import { emptyStores, loadStores, storesPath, storeTokenPath, updateStores } from "../lib/stores";
import { EVERY_PROJECT_READS } from "./every";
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
const dataOf = (reply: Reply<unknown>): unknown => (reply.ok ? reply.data : undefined);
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

    test("all switches the projects filter off, so the read is of every project, not of the named ones", async () => {
        fakeServer(() => okAnswer());

        const reply = await callWorkDoor("facets", { projects: [PROJECT, "Folder"], all: true }, UNBOUND);

        expect(codes(reply)).not.toContain("STORE_MIXED");
        expect(bodyOf(sent[0]).params).toEqual({ projects: [PROJECT] });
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

describe("a read of every project", () => {
    /** This machine holds two projects of its own and an old copy of the bound one. */
    const SIDE = "Side";
    const EARLY = "2000-01-01T00:00:00.000Z";
    const refs: Record<string, string> = {};
    let before: string | undefined;
    let copy: { nodes: Record<string, unknown>[] };

    const local: WorkDoorCall = { ...HUB, store: "local" };
    const add = async (project: string, title: string) => {
        const here: WorkDoorCall = { caller: { kind: "surface", project, surface: "hub" }, store: "local" };
        const reply = await callWorkDoor("add", { title, type: "task", tags: ["ui"] }, here);
        expect(reply.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        return (dataOf(reply) as { items: { id: string }[] }).items[0]?.id ?? "";
    };
    const titles = (data: unknown) => (data as { nodes: { title: string }[] }).nodes.map((node) => node.title);
    const methodOf = (request: Sent) => request.url.split("/").at(-1) ?? "";

    const LATE = "2999-01-01T00:00:00.000Z";
    const change = (seq: number, ts: string, summary: string) => ({
        seq,
        ts,
        item: "w_server01",
        project: PROJECT,
        kind: "created",
        actor: "owner",
        summary,
    });

    interface Feed {
        changes: { seq: number; project: string; store?: string; summary: string }[];
        head: number;
        heads?: Record<string, number>;
        befores?: Record<string, number>;
    }

    const feed = async (params: object, door: WorkDoorCall = HUB) => {
        const reply = await callWorkDoor("changes", params, door);
        expect(codes(reply)).toEqual([]);
        return dataOf(reply) as Feed;
    };
    const asked = () => sent.map((request) => (bodyOf(request) as { params: object }).params);
    const SIDE_DOOR: WorkDoorCall = { caller: { kind: "surface", project: SIDE, surface: "hub" } };

    /** The server of the bound project: one item, the same shape as the old copy under another title. */
    function boundServer(failures = 0, notes: object[] = [], shown: Record<string, string> = {}): void {
        const data: Record<string, unknown> = {
            outline: {
                nodes: copy.nodes.map((node) => (node.type === "project" ? node : { ...node, title: "server item" })),
                truncated: false,
            },
            facets: {
                projects: { [PROJECT]: 4 },
                states: { open: 4 },
                types: { task: 4 },
                severities: {},
                tags: [{ tag: "UI", count: 4 }],
                workers: [],
                waiting: {},
                assignees: {},
            },
            tags: {
                tags: [{ name: "ui", saved: false, scope: "", usages: 4, open: 4, variants: [], projects: [PROJECT] }],
            },
            projects: [PROJECT, "Theirs"],
            list: [{ ref: "w_server01", title: "server item", project: PROJECT, state: "open", created: EARLY }],
            count: { count: 4 },
            triage: [
                {
                    ref: "w_server01",
                    group: "spotted",
                    type: "bug",
                    state: "spotted",
                    title: "server spot",
                    createdTs: EARLY,
                    next: [],
                },
            ],
            sessions: {
                sessions: [
                    {
                        sessionId: "test-session",
                        harness: "claude",
                        harnessLabel: null,
                        title: null,
                        project: PROJECT,
                        model: null,
                        lastAt: EARLY,
                        live: null,
                        items: 5,
                        projects: [PROJECT],
                    },
                ],
                truncated: false,
            },
            watching: { items: ["w_server01"] },
            changes: { changes: [change(7, LATE, "server new"), change(6, EARLY, "server old")], head: 7 },
            sprints: { today: "2026-12-30", sprints: [] },
        };
        const notHeld = {
            v: 1,
            verb: "show",
            ok: false,
            diagnostics: [{ code: "NOT_FOUND", severity: "error", message: "No such item." }],
            next: [],
        };
        const refusal = {
            v: 1,
            verb: "triggers",
            ok: false,
            diagnostics: [{ code: "NO_CAPABILITY", severity: "error", message: "This store runs no triggers." }],
            next: [],
        };
        fakeServer((request) => {
            const method = methodOf(request);

            if (method === "show") {
                const state = shown[String((bodyOf(request) as { params: { ref: string } }).params.ref)];

                if (state === "down") {
                    return { ...notHeld, diagnostics: [{ code: "INTERNAL", severity: "error", message: "Down." }] };
                }

                return state === undefined ? notHeld : okAnswer({ item: { state } });
            }

            return method === "triggers"
                ? refusal
                : { ...okAnswer(data[method]), diagnostics: method === "count" ? notes : [] };
        }, failures);
    }

    beforeAll(async () => {
        const saved = existsSync(storesPath()) ? readFileSync(storesPath(), "utf8") : undefined;
        await (await security.secrets()).set(ref.path, TOKEN);
        await updateStores((file) => {
            file.projects = {};
        });
        const parent = await add(PROJECT, "old copy");
        await add(SIDE, "side item");
        refs.copy = parent;
        refs.side = await add("Holder", "holder");
        const below = await add(PROJECT, "copy below");
        expect((await callWorkDoor("edit", { ref: below, parent: refs.side }, local)).ok).toBe(true);
        const kid = await add("Kid", "kid of an old copy");
        expect((await callWorkDoor("edit", { ref: kid, parent }, local)).ok).toBe(true);
        const outline = await callWorkDoor("outline", { project: PROJECT }, local);
        const nodes = (dataOf(outline) as { nodes: Record<string, unknown>[] }).nodes;
        const every = await callWorkDoor("outline", {}, local);
        const node = (dataOf(every) as { nodes: Record<string, unknown>[] }).nodes.find(
            (row) => row.ref === `project:${PROJECT}` || (row.type === "project" && row.project === PROJECT)
        );
        copy = { nodes: [node ?? {}, { ...nodes[0], key: `${node?.ref}>${parent}`, above: node?.ref, depth: 1 }] };
        for (const [project, title] of [
            [PROJECT, "old spot"],
            ["Holder", "holder spot"],
        ]) {
            const here: WorkDoorCall = { caller: { kind: "surface", project, surface: "hub" }, store: "local" };
            expect((await callWorkDoor("spot", { title, type: "bug" }, here)).ok).toBe(true);
        }

        // A project with a sprint and a saved tag and no item, and a tag saved for the bound one here.
        const sprint = { name: "one", project: "Empty", start: "2026-12-01", end: "2026-12-14" };
        expect((await callWorkDoor("sprintSet", sprint, local)).ok).toBe(true);
        expect((await callWorkDoor("tagSet", { name: "later", scope: "Empty", saved: true }, local)).ok).toBe(true);
        expect((await callWorkDoor("tagSet", { name: "stale", scope: PROJECT, saved: true }, local)).ok).toBe(true);

        for (const ref of [refs.copy, refs.side]) {
            expect((await callWorkDoor("watch", { ref }, local)).ok).toBe(true);
        }

        // One agent session made an item of each: a local one and one of the bound project.
        await env.testing.withOverrides({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "test-session" }, async () => {
            for (const project of [PROJECT, "Holder"]) {
                const made = await callWorkDoor("add", { title: `agent ${project}`, type: "task" }, { store: "local" });
                const id = (dataOf(made) as { items: { id: string }[] }).items[0]?.id ?? "";
                expect((await callWorkDoor("move", { ref: id, project }, local)).ok).toBe(true);
            }
        });
        before = saved;
    });

    afterAll(() => {
        if (before !== undefined) {
            writeFileSync(storesPath(), before);
        }
    });

    async function bind(): Promise<void> {
        await updateStores((file) => {
            file.stores.team = entry;
            file.projects = { [PROJECT]: { store: "team" } };
        });
        restore.push(() => {
            const file = loadStores();

            if (file.kind === "ok") {
                writeFileSync(storesPath(), SafeJSON.stringify({ ...file.file, projects: {} }));
            }
        });
    }

    test("an outline shows the local projects and the bound one once each, from its server", async () => {
        await bind();
        boundServer();

        const reply = await callWorkDoor("outline", {}, HUB);
        const shown = titles(dataOf(reply));

        expect(reply.diagnostics).toEqual([]);
        expect(shown.filter((title) => title === PROJECT)).toEqual([PROJECT]);
        expect(shown).toContain("server item");
        expect(shown).toContain("side item");
        expect(shown).not.toContain("old copy");
        expect(bodyOf(sent[0]).params).toEqual({ projects: [PROJECT] });
        // The child of the old copy stays, under its own project.
        const nodes = (dataOf(reply) as { nodes: { title: string; above: string | null; depth: number }[] }).nodes;
        expect(nodes.find((node) => node.title === "kid of an old copy")).toMatchObject({
            above: "project:Kid",
            depth: 1,
        });
    });

    test("the limit of an outline holds for the merged tree", async () => {
        await bind();
        boundServer();

        const reply = await callWorkDoor("outline", { limit: 1 }, HUB);
        const data = dataOf(reply) as { nodes: { type: string }[]; truncated: boolean };

        expect(data.nodes.filter((node) => node.type !== "project").length).toBe(1);
        expect(data.truncated).toBe(true);
    });

    test("facets and tags add up, and the old copy is not counted", async () => {
        await bind();
        boundServer();
        const own = await callWorkDoor("facets", { projects: [SIDE, "Kid", "Holder"] }, local);
        const side = Reflect.get(Object(dataOf(own)), "projects");

        const facets = await callWorkDoor("facets", { all: true }, HUB);
        const tags = await callWorkDoor("tags", { all: true }, HUB);

        expect(dataOf(facets)).toMatchObject({ projects: { ...side, [PROJECT]: 4 } });
        const counted = (dataOf(own) as { tags: { count: number }[] }).tags[0]?.count ?? 0;
        expect(dataOf(facets)).toMatchObject({ tags: [{ count: counted + 4 }] });
        expect((dataOf(tags) as { tags: { name: string }[] }).tags.find((row) => row.name === "ui")).toMatchObject({
            usages: counted + 4,
        });
    });

    test("the list of projects holds the server's bound ones only", async () => {
        await bind();
        boundServer();

        const reply = await callWorkDoor("projects", {}, HUB);

        expect(dataOf(reply)).toContain(PROJECT);
        expect(dataOf(reply)).toContain(SIDE);
        expect(dataOf(reply)).not.toContain("Theirs");
    });

    test("a server that does not answer leaves the local part and a warning that names it", async () => {
        await bind();
        boundServer(5);

        const reply = await callWorkDoor("outline", {}, HUB);

        expect(reply.ok).toBe(true);
        expect(titles(dataOf(reply))).toContain("side item");
        expect(titles(dataOf(reply))).not.toContain("old copy");
        expect(reply.diagnostics).toMatchObject([{ code: "STORE_MISSING", severity: "warning" }]);
        expect(reply.diagnostics[0]?.message).toContain("The store team");
        expect(reply.diagnostics[0]?.message).toContain(PROJECT);
    });

    test("when no store answers, the read fails and names each", async () => {
        await bind();
        boundServer(5);

        const reply = await callWorkDoor("outline", { depth: 0 }, HUB);

        expect(reply.ok).toBe(false);
        expect(codes(reply)).toEqual(["STORE_MISSING", "STORE_MISSING"]);
    });

    test("a named project, and a named store, are one store", async () => {
        await bind();
        boundServer();

        const side = await callWorkDoor("outline", { project: SIDE }, HUB);
        expect(sent).toEqual([]);
        expect(titles(dataOf(side))).toEqual(["side item"]);

        await callWorkDoor("outline", { project: PROJECT }, HUB);
        await callWorkDoor("outline", {}, local);
        expect(sent.map(methodOf)).toEqual(["outline"]);
    });

    test("with no stores.json the read is this machine's alone", async () => {
        const aside = `${storesPath()}.aside`;
        renameSync(storesPath(), aside);
        restore.push(() => renameSync(aside, storesPath()));
        boundServer();

        const reply = await callWorkDoor("outline", {}, HUB);

        expect(titles(dataOf(reply))).toContain("old copy");
        expect(sent).toEqual([]);
    });

    test("a list is one list in the store's order, pages over both stores and drops the old copy", async () => {
        await bind();
        boundServer();

        const all = await callWorkDoor("list", {}, HUB);
        const next = await callWorkDoor("list", { after: "w_server01", limit: 1 }, HUB);
        const lost = await callWorkDoor("list", { after: "w_nowhere" }, HUB);

        const rows = dataOf(all) as Record<string, unknown>[];
        expect(rows[0]).toEqual({ ref: "w_server01", title: "server item", project: PROJECT, state: "open" });
        expect(rows.map((row) => row.title)).toContain("side item");
        expect(rows.map((row) => row.project)).toEqual([PROJECT, ...rows.slice(1).map((row) => row.project)]);
        expect(rows.filter((row) => row.project === PROJECT).length).toBe(1);
        expect((dataOf(next) as { title: string }[]).map((row) => row.title)).toEqual(["side item"]);
        expect(codes(lost)).toContain("NOT_FOUND");
    });

    test("a count adds up without the old copy", async () => {
        await bind();
        boundServer();
        const own = await callWorkDoor("count", { projects: [SIDE, "Kid", "Holder"] }, local);

        const reply = await callWorkDoor("count", {}, HUB);

        expect(dataOf(reply)).toEqual({ count: (dataOf(own) as { count: number }).count + 4 });
    });

    test("the snoozed items that the stores left out make one note", async () => {
        await bind();
        boundServer(0, [{ code: "SNOOZED_HIDDEN", severity: "info", message: "2 snoozed items are left out." }]);
        const snoozed = await add("Later", "snoozed item");
        const until = { ref: snoozed, until: "2999-01-01" };
        expect((await callWorkDoor("snooze", until, local)).ok).toBe(true);

        const reply = await callWorkDoor("count", {}, HUB);

        expect(reply.diagnostics.map((note) => note.message)).toEqual([expect.stringMatching(/^3 snoozed items/)]);
    });

    test("triage has the server's rows and this machine's, without the old copy's", async () => {
        await bind();
        boundServer();

        const reply = await callWorkDoor("triage", {}, HUB);

        const shown = (dataOf(reply) as { title: string }[]).map((row) => row.title);
        expect(shown).toContain("server spot");
        expect(shown).toContain("holder spot");
        expect(shown).not.toContain("old spot");
    });

    test("a session counts its items of each store once", async () => {
        await bind();
        boundServer();

        const reply = await callWorkDoor("sessions", {}, HUB);

        const rows = (dataOf(reply) as { sessions: { sessionId: string; items: number; projects: string[] }[] })
            .sessions;
        expect(rows.filter((row) => row.sessionId === "test-session")).toMatchObject([
            { items: 6, projects: [PROJECT, "Holder"].sort() },
        ]);
    });

    test("the watched items are those of both stores, without the old copy", async () => {
        await bind();
        boundServer();

        const reply = await callWorkDoor("watching", {}, HUB);

        const items = (dataOf(reply) as { items: string[] }).items;
        expect(items).toContain("w_server01");
        expect(items).toContain(refs.side);
        expect(items).not.toContain(refs.copy);
    });

    test("a server with no triggers is named, and this machine's triggers all stay", async () => {
        await bind();
        boundServer();
        expect((await callWorkDoor("snooze", { ref: refs.copy, until: "2999-01-01" }, local)).ok).toBe(true);

        const reply = await callWorkDoor("triggers", {}, HUB);

        expect(reply.ok).toBe(true);
        const { rows } = dataOf(reply) as { rows: { item: string }[] };
        expect(rows.map((row) => row.item)).toContain(refs.copy);
        expect(codes(reply)).toEqual(["STORE_MISSING"]);
        expect(reply.diagnostics[0]?.message).toContain("This store runs no triggers.");
    });

    test("a sprint and a saved tag of a local project with no item stay; a tag saved for a bound one goes", async () => {
        await bind();
        boundServer();

        const sprints = await callWorkDoor("sprints", {}, HUB);
        const tags = await callWorkDoor("tags", {}, HUB);

        expect(dataOf(sprints)).toMatchObject({ sprints: [{ project: "Empty", name: "one" }] });
        const names = (dataOf(tags) as { tags: { name: string }[] }).tags.map((row) => row.name);
        expect(names).toContain("later");
        expect(names).not.toContain("stale");
    });

    test("the counts above an old copy leave it out", async () => {
        await bind();
        boundServer();

        const reply = await callWorkDoor("outline", {}, HUB);

        const nodes = (dataOf(reply) as { nodes: { title: string; children: number; rollup: { total: number } }[] })
            .nodes;
        expect(nodes.find((node) => node.title === "holder")).toMatchObject({ children: 0, rollup: { total: 0 } });
        const rows = await callWorkDoor("list", { fields: ["title", "children"] }, HUB);
        expect((dataOf(rows) as { title: string; children: number }[]).find((row) => row.title === "holder")).toEqual({
            title: "holder",
            children: 0,
        });
    });

    test("an outline with all: false is grouped by project as every other", async () => {
        await bind();
        boundServer();

        const reply = await callWorkDoor("outline", { all: false }, HUB);

        const tops = (dataOf(reply) as { nodes: { type: string; depth: number }[] }).nodes.filter(
            (node) => node.depth === 0
        );
        expect(tops.length).toBeGreaterThan(1);
        expect(tops.every((node) => node.type === "project")).toBe(true);
    });

    test("changes of every store come by time, each with its store and its cursors", async () => {
        await bind();
        boundServer();
        const own = await feed({ limit: 500 }, local);
        const mine = own.changes.filter((row) => row.project !== PROJECT);

        const all = await feed({ limit: 500 });
        const first = await feed({ limit: 1 });

        expect(all.changes.at(0)?.summary).toBe("server new");
        expect(all.changes.at(-1)?.summary).toBe("server old");
        expect(all.changes.filter((row) => row.store === "local").map((row) => row.seq)).toEqual(
            mine.map((row) => row.seq)
        );
        expect(all.heads).toEqual({ local: own.head, team: 7 });
        expect(all.head).toBe(own.head);
        expect(first.befores).toEqual({ local: (mine[0]?.seq ?? 0) + 1, team: 7 });
    });

    test("a cursor of several stores gives each store its number, and a cut read goes on where it was", async () => {
        await bind();
        boundServer();
        const own = await feed({ since: 0, follow: true, limit: 500 }, local);
        const oldest = own.changes.filter((row) => row.project !== PROJECT).at(-1)?.seq ?? 0;

        const cut = await feed({ since: "local:0,team:5", follow: true, limit: 1 });

        expect(asked()).toEqual([{ since: 5, follow: true, limit: 1, projects: [PROJECT] }]);
        expect(cut.changes.map((row) => [row.store, row.summary])).toEqual([["team", "server old"]]);
        expect(cut.heads).toEqual({ team: 6, local: oldest - 1 });

        sent.length = 0;
        const paged = await feed({ before: "local:4,team:7" });
        expect(asked()).toEqual([{ before: 7, projects: [PROJECT] }]);
        expect(paged.changes.filter((row) => row.store === "local").every((row) => row.seq < 4)).toBe(true);
    });

    test("a follow read starts a store that the cursor has no entry of at its first change", async () => {
        await bind();
        boundServer();

        await feed({ since: "local:0", follow: true });

        expect(asked()).toEqual([{ since: 0, follow: true, projects: [PROJECT] }]);
    });

    test("the table of a read over several stores names each row's store", async () => {
        await bind();
        boundServer();

        const data = await feed({ limit: 2 });
        const table = workFormatters().changes.table?.(data as ChangesResult);

        expect(table?.columns.map((column) => column.key)).toContain("store");
        expect(table?.rows[0]).toMatchObject({ store: "team", seq: 7 });
    });

    test("an all-tags row keeps the facts of the saved tag", () => {
        const row = { scope: "", usages: 1, open: 1, variants: [], projects: [] };
        const part = (tag: object) => ({
            data: { tags: [{ ...row, ...tag }] },
            local: false,
            store: "team",
            owns: () => true,
            taken: [],
        });

        const merged = EVERY_PROJECT_READS.tags?.merge(
            [
                part({ name: "UI", saved: true, color: "red", note: "kept" }),
                part({ name: "ui", saved: false, color: "blue", usages: 5 }),
            ],
            {}
        );

        expect(merged).toMatchObject({ tags: [{ name: "UI", color: "red", note: "kept", usages: 6 }] });
    });

    test("a count is never negative when a write lands between the two reads of this machine", () => {
        const row = { name: "ui", saved: true, scope: "", variants: [], projects: [] };
        const local = (data: object, taken: object) => [
            { data, local: true, store: "local", owns: () => true, taken: [taken] },
        ];

        const tags = EVERY_PROJECT_READS.tags?.merge(
            local({ tags: [{ ...row, usages: 1, open: 0 }] }, { tags: [{ ...row, usages: 2, open: 1 }] }),
            {}
        );
        const session = {
            sessionId: "s",
            harness: "claude",
            harnessLabel: null,
            title: null,
            project: null,
            model: null,
            lastAt: EARLY,
            live: null,
            projects: [],
        };
        const sessions = EVERY_PROJECT_READS.sessions?.merge(
            local(
                { sessions: [{ ...session, items: 1 }], truncated: false },
                { sessions: [{ ...session, items: 2 }], truncated: false }
            ),
            {}
        );

        expect(tags).toMatchObject({ tags: [{ usages: 0, open: 0 }] });
        expect(sessions).toMatchObject({ sessions: [{ items: 0 }] });
    });

    test("a store that does not answer keeps its cursor", async () => {
        await bind();
        boundServer(5);

        const reply = await callWorkDoor("changes", { since: "local:0,team:5" }, HUB);

        expect(codes(reply)).toEqual(["STORE_MISSING"]);
        expect((dataOf(reply) as Feed).heads?.team).toBe(5);
    });

    test("the text of a read over several stores names each row's store and the next cursors", async () => {
        await bind();
        boundServer();
        const data = await feed({ limit: 2 });

        const lines = workFormatters().changes.text(data as ChangesResult, { tty: false, width: 120 });

        expect(lines[0]).toStartWith("team:7  ");
        expect(lines.at(-1)).toContain(`--since local:${data.heads?.local},team:7`);
        expect(lines.at(-1)).toContain(`--before local:${data.befores?.local},team:7`);
    });

    test("a number cursor reads one store, as before", async () => {
        await bind();
        boundServer();

        await feed({ since: 3 });
        const side = await feed({ since: 3 }, SIDE_DOOR);

        expect(asked()).toEqual([{ since: 3 }]);
        expect(side.heads).toBeUndefined();
    });

    test("a cursor of several stores that reaches one store counts that store's entry", async () => {
        await bind();
        boundServer();
        const after = await feed({ since: "local:3,team:9", project: SIDE });
        const same = await feed({ since: 3, project: SIDE });

        const lost = await callWorkDoor("changes", { since: "team:9", project: SIDE }, HUB);
        await feed({ since: "local:3,team:9", project: PROJECT });

        expect(after).toEqual(same);
        expect(codes(lost)).toEqual(["BAD_CURSOR"]);
        expect(asked()).toEqual([{ since: 9, project: PROJECT }]);
        expect(storeCursor("2026-01-01T12:00")).toBeUndefined();
    });

    test("follow gives one store's oldest changes first", async () => {
        const all = await feed({ since: 0, limit: 500 }, local);

        const oldest = await feed({ since: 0, follow: true, limit: 1 }, local);

        expect(oldest.changes.map((row) => row.seq)).toEqual([all.changes.at(-1)?.seq ?? -1]);
    });

    /** A local item that an old copy of a bound one blocks. */
    async function blockedByCopy(title: string): Promise<{ blocker: string; blocked: string }> {
        const blocker = await add(PROJECT, `blocker of ${title}`);
        const blocked = await add("Waits", title);
        const link = await callWorkDoor("link", { ref: blocker, kind: "blocks", to: blocked }, local);
        expect(link.ok).toBe(true);
        return { blocker, blocked };
    }

    const blockedIn = async (blocked: string) => {
        const reply = await callWorkDoor("outline", {}, HUB);
        const { nodes } = dataOf(reply) as { nodes: { ref: string; blockedBy: number; ready: boolean }[] };
        const node = nodes.find((row) => row.ref === blocked);
        return { blockedBy: node?.blockedBy, ready: node?.ready };
    };
    const titlesOf = async (params: object, door: WorkDoorCall) =>
        (dataOf(await callWorkDoor("list", params, door)) as { title: string }[]).map((row) => row.title);
    const WAITS_DOOR: WorkDoorCall = { caller: { kind: "surface", project: "Waits", surface: "hub" } };

    test("a blocker that its server has done no longer blocks, in every read and in one project's", async () => {
        await bind();
        const { blocker, blocked } = await blockedByCopy("freed");
        boundServer(0, [], { [blocker]: "done" });

        expect(await blockedIn(blocked)).toEqual({ blockedBy: 0, ready: true });
        expect(await titlesOf({ blocked: true }, HUB)).not.toContain("freed");
        expect(await titlesOf({ project: "Waits", ready: true }, WAITS_DOOR)).toContain("freed");
        // Asked for this machine's store by name, it says what it holds.
        expect(await titlesOf({ project: "Waits", ready: true }, local)).not.toContain("freed");
    });

    test("a blocker that its server holds open, or does not hold, stays", async () => {
        await bind();
        const open = await blockedByCopy("still waits");
        const unknown = await blockedByCopy("waits on an unknown");
        boundServer(0, [], { [open.blocker]: "active" });

        expect(await blockedIn(open.blocked)).toEqual({ blockedBy: 1, ready: false });
        expect(await blockedIn(unknown.blocked)).toEqual({ blockedBy: 1, ready: false });
    });

    test("a blocker reopened on its server blocks again, though the old copy is done", async () => {
        await bind();
        const { blocker, blocked } = await blockedByCopy("reopened there");
        expect((await callWorkDoor("drop", { refs: [blocker], why: "old" }, local)).ok).toBe(true);
        boundServer(0, [], { [blocker]: "reopened" });

        expect(await blockedIn(blocked)).toEqual({ blockedBy: 1, ready: false });
    });

    test("a server that does not answer leaves the blocker, with a warning", async () => {
        await bind();
        await blockedByCopy("unheard");
        boundServer(50);

        const reply = await callWorkDoor("list", { project: "Waits", blocked: true }, WAITS_DOOR);

        expect((dataOf(reply) as { title: string }[]).map((row) => row.title)).toContain("unheard");
        expect(codes(reply)).toEqual(["STORE_MISSING"]);
    });

    test("a read of every project says when a server did not give a blocker, though it answered the rest", async () => {
        await bind();
        const { blocker } = await blockedByCopy("half heard");
        boundServer(0, [], { [blocker]: "down" });

        const reply = await callWorkDoor("list", { blocked: true }, HUB);

        expect((dataOf(reply) as { title: string }[]).map((row) => row.title)).toContain("half heard");
        expect(codes(reply)).toEqual(["STORE_MISSING"]);
    });

    test("one project's read asks only for the blockers of its own items", async () => {
        await bind();
        const here = await blockedByCopy("asked about");
        const there = await add(PROJECT, "blocker elsewhere");
        const waiting = await add("Elsewhere", "waits elsewhere");
        expect((await callWorkDoor("link", { ref: there, kind: "blocks", to: waiting }, local)).ok).toBe(true);
        boundServer();

        await callWorkDoor("list", { project: "Waits", blocked: true }, WAITS_DOOR);

        const shown = asked().map((params) => (params as { ref?: string }).ref);
        expect(shown).toContain(here.blocker);
        expect(shown).not.toContain(there);
    });

    test("only reads are fanned out", () => {
        for (const method of Object.keys(EVERY_PROJECT_READS) as WorkMethodName[]) {
            expect(workMethods[method].effect).toBe("read");
        }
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
