import { describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import { workMethods } from "./api";
import { originFor, type Pairing } from "./connectors/types";
import { workFormatters } from "./formatters";
import { callWork, type WorkSession } from "./handlers";
import { mirrorSessionTodos } from "./legacy/session-todos";
import { type Actor, asItemId } from "./model/item";
import type { ShowResult } from "./read";
import { resolveWorkRules } from "./rules/resolve";
import { type WorkContext, type WriteData, write } from "./service";
import type { IndexedSession, SessionIndex } from "./sessions";
import { applyChange } from "./store/apply";
import { openWorkDb } from "./store/db";
import type { WorkCommand } from "./store/decide";

let n = 0;

function data<T>(reply: Reply<T>): T {
    if (!reply.ok) {
        throw new Error(reply.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
    }

    return reply.data;
}

function ctx(db: ReturnType<typeof openWorkDb>): WorkContext {
    const actor: Actor = {
        kind: "agent",
        harness: "claude",
        sessionId: "s1",
        sessionTitle: null,
        model: null,
        host: null,
        subagentId: null,
        project: "App",
        repoRoot: null,
        branch: null,
        commitSha: null,
    };
    return {
        db,
        actor,
        project: "App",
        ports: {
            legacy: { write: async () => ({ ok: false }), check: async (actions) => actions.map(() => ({ ok: true })) },
            delivery: { place: async () => null, deliver: async () => ({ outcome: "unknown", to: null, at: "" }) },
        },
        random: () => `x${String(n++).padStart(7, "0")}`,
    };
}

function recordPairing(
    ctx: WorkContext,
    row: Pick<Pairing, "item" | "connector" | "remoteKey" | "state" | "note"> & { born?: Pairing["born"] }
) {
    const born = row.born ?? "local";
    const ts = "2026-01-01T00:00:00.000Z";
    const pairing: Pairing = { ...row, born, origin: originFor(born), updatedTs: ts };
    applyChange(ctx.db, {
        v: 1,
        ts,
        item: row.item,
        kind: "paired",
        actor: ctx.actor,
        origin: { via: "connector", id: row.connector },
        payload: { pairing },
    });
}

function sessionOf(ctx: WorkContext): WorkSession {
    return {
        ctx,
        call: {},
        alive: async () => null,
        // No test reads this Mac's T3 Code state.
        threadTitles: async () => new Map(),
        context: async () => {
            throw new Error("A read of the store should not need session context");
        },
    };
}

describe("the wire schemas of the read methods match what the handlers return", () => {
    test("list pages across the 5000-row boundary with stable ordering for tied timestamps", async () => {
        const db = openWorkDb(":memory:");
        try {
            const fixture = ctx(db);
            const ts = "2026-11-19T06:00:00.000Z";
            db.run(
                `WITH RECURSIVE numbers(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM numbers WHERE i < 5000)
                 INSERT INTO items (id, type, state, project, rev, title, created_by, created_ts, updated_ts)
                 SELECT printf('w_%08d', i), 'task', 'done', 'App', 1, 'Closed fixture', ?, ?, ? FROM numbers`,
                [SafeJSON.stringify(fixture.actor), ts, ts]
            );
            const session: WorkSession = {
                ctx: fixture,
                call: {},
                alive: async () => null,
                context: async () => {
                    throw new Error("Unexpected request for context");
                },
            };
            const params = { project: "App", fields: ["ref"], limit: 5000 };
            const first = workMethods.list.result.parse(data(await callWork("list", params, session)));
            expect(first).toHaveLength(5000);
            expect(data(await callWork("list", { ...params, after: first.at(-1)?.ref }, session))).toEqual([
                { ref: "w_00005000" },
            ]);
        } finally {
            db.close();
        }
    });
    test("show resolves old session-task IDs through the Work door before and after import", async () => {
        const db = openWorkDb(":memory:");
        try {
            const row = {
                id: "t_1_fixture",
                sessionId: "fixture",
                number: 1,
                prompt: "Check the export",
                state: "implemented",
                project: "Orchard",
                updatedTs: "2026-11-19T06:00:00.000Z",
            };
            const session: WorkSession = {
                ctx: ctx(db),
                call: {},
                alive: async () => null,
                context: async () => {
                    throw new Error("Unexpected request for context");
                },
                legacySessionTodo: (ref) => (ref === row.id ? row : undefined),
            };

            expect(data(await callWork("show", { ref: row.id }, session))).toMatchObject({
                item: { id: row.id, state: "done", title: row.prompt, project: "Orchard" },
                log: [],
            });
            mirrorSessionTodos(db, [row], () => "fixture1");
            expect(data(await callWork("show", { ref: row.id }, session))).toMatchObject({
                item: { id: "w_fixture1", state: "done" },
                log: [{ kind: "created" }, { kind: "pointed" }],
            });
        } finally {
            db.close();
        }
    });
    test("list, tree and triage parse with the result schema of the method table", async () => {
        const db = openWorkDb(":memory:");

        try {
            const c = ctx(db);
            c.rules = resolveWorkRules([
                {
                    layer: "config.project",
                    rules: {
                        connectors: {
                            tracker: {
                                enabled: true,
                                settings: { server: "Issue desk", project: "desk" },
                                linkTemplate: "https://tracker.example/p/{project}/t/{key}",
                            },
                        },
                    },
                },
            ]);
            const create = async (command: WorkCommand) => data(await write(c, command)).items[0].id;
            const bug = await create({
                verb: "spot",
                title: "a bug",
                type: "bug",
                severity: "high",
                fields: { where: "a.ts:1" },
            });
            const epic = await create({ verb: "add", title: "an epic", type: "epic" });
            const task = await create({ verb: "add", title: "a member", type: "task", parent: epic });
            const unpaired = await create({ verb: "spot", title: "unpaired", type: "bug", fields: {} });
            recordPairing(c, { item: epic, connector: "tracker", remoteKey: "EP-1", state: "in-sync" });
            recordPairing(c, {
                item: task,
                connector: "tracker",
                remoteKey: "TK-2",
                born: "remote",
                state: "drift",
                note: "changed here, owned outside: title",
            });
            recordPairing(c, {
                item: bug,
                connector: "tracker",
                remoteKey: "BG-3",
                state: "drift",
                note: "changed outside, owned here: state",
            });
            recordPairing(c, { item: bug, connector: "mirror", remoteKey: "M-4", state: "held" });
            const session: WorkSession = {
                ctx: c,
                call: {},
                alive: async () => null,
                context: async () => {
                    throw new Error("A read of the store should not need session context");
                },
            };

            for (const method of ["list", "config"] as const) {
                const reply = await callWork(method, {}, session);
                expect(reply.ok).toBe(true);
                const parsed = workMethods[method].result.safeParse(reply.ok ? reply.data : null);
                expect(parsed.success ? "ok" : `${method}: ${parsed.error.message}`).toBe("ok");
            }

            // A property missing from the schema gets stripped on the way to Swift.
            const tree = workMethods.tree.result.parse(data(await callWork("tree", {}, session)));
            expect(tree.containers).toHaveLength(1);
            expect(tree.containers[0].pairings).toEqual([
                {
                    connector: "tracker",
                    displayName: "Issue desk",
                    enabled: true,
                    remoteKey: "EP-1",
                    state: "in-sync",
                    url: "https://tracker.example/p/desk/t/EP-1",
                },
            ]);
            expect(tree.containers[0].members[0].pairings).toEqual([
                {
                    connector: "tracker",
                    displayName: "Issue desk",
                    enabled: true,
                    remoteKey: "TK-2",
                    state: "drift",
                    url: "https://tracker.example/p/desk/t/TK-2",
                    driftDirection: "local",
                    note: "changed here, owned outside: title",
                },
            ]);
            const rows = workMethods.triage.result.parse(data(await callWork("triage", {}, session)));
            expect(rows.find((row) => row.ref === bug)?.pairings).toEqual([
                { connector: "mirror", enabled: false, remoteKey: "M-4", state: "held" },
                {
                    connector: "tracker",
                    displayName: "Issue desk",
                    enabled: true,
                    remoteKey: "BG-3",
                    state: "drift",
                    url: "https://tracker.example/p/desk/t/BG-3",
                    driftDirection: "remote",
                    note: "changed outside, owned here: state",
                },
            ]);
            // The feed names the outside item of a paired change as the rows do: the tracker's name and its address.
            const feed = workMethods.changes.result.parse(
                data(await callWork("changes", { kinds: ["paired"] }, session))
            );
            const named = feed.changes.filter((row) => row.item === bug).map((row) => row.pairing);
            expect(named).toContainEqual({
                connector: "tracker",
                displayName: "Issue desk",
                remoteKey: "BG-3",
                url: "https://tracker.example/p/desk/t/BG-3",
            });
            expect(named).toContainEqual({ connector: "mirror", remoteKey: "M-4" });
            const plainRow = rows.find((row) => row.ref === unpaired);
            expect(plainRow).toBeDefined();
            expect(plainRow).not.toHaveProperty("pairings");

            // The overview's read: every failed or drifted pairing, also of a closed item in no tree.
            const closed = await create({ verb: "spot", title: "closed and failing", type: "bug", fields: {} });
            data(await write(c, { verb: "finish", ref: closed, proof: "p", commits: ["abc1234"] }));
            recordPairing(c, {
                item: closed,
                connector: "tracker",
                remoteKey: "BG-5",
                state: "failed",
                note: "temporarily unavailable",
            });
            const failing = workMethods.list.result.parse(
                data(await callWork("list", { pairing: ["failed", "drift"] }, session))
            );
            expect(
                failing.map((row) => [
                    row.ref,
                    row.state,
                    row.pairings?.map((pairing) => `${pairing.connector} ${pairing.remoteKey} ${pairing.state}`),
                ])
            ).toEqual([
                [bug, "spotted", ["tracker BG-3 drift"]],
                [task, "open", ["tracker TK-2 drift"]],
                [closed, "done", ["tracker BG-5 failed"]],
            ]);
            expect(failing.at(-1)).toMatchObject({
                title: "closed and failing",
                pairings: [{ displayName: "Issue desk", enabled: true, note: "temporarily unavailable" }],
            });
            const text = workFormatters().list.text(failing, { tty: false, width: 120 });
            expect(text).toContain("    tracker BG-5  failed: temporarily unavailable");
        } finally {
            db.close();
        }
    });

    test("list orders by the last change, newest first, each row with updated; the after cursor is refused with it", async () => {
        const db = openWorkDb(":memory:");
        try {
            const c = ctx(db);
            const session = sessionOf(c);
            const create = async (title: string) =>
                data(await write(c, { verb: "spot", title, type: "bug", fields: {} })).items[0].id;
            const first = await create("first");
            const second = await create("second");
            const third = await create("third");
            const stamps: [string, string][] = [
                [first, "2026-01-03T00:00:00.000Z"],
                [second, "2026-01-01T00:00:00.000Z"],
                [third, "2026-01-02T00:00:00.000Z"],
            ];

            for (const [id, ts] of stamps) {
                db.run("UPDATE items SET updated_ts = ? WHERE id = ?", [ts, id]);
            }

            const rows = workMethods.list.result.parse(
                data(await callWork("list", { order: "updated", limit: 2 }, session))
            );
            expect(rows.map((row) => [row.ref, row.updated])).toEqual([
                [first, "2026-01-03T00:00:00.000Z"],
                [third, "2026-01-02T00:00:00.000Z"],
            ]);
            expect(rows[0]).toMatchObject({ project: "App", state: "spotted", type: "bug", title: "first" });
            const created = workMethods.list.result.parse(data(await callWork("list", {}, session)));
            expect(created.map((row) => row.ref)).toEqual([first, second, third]);

            const paged = await callWork("list", { order: "updated", after: first }, session);
            expect(paged.ok ? "ok" : paged.diagnostics[0].code).toBe("INCOMPATIBLE_FILTERS");
        } finally {
            db.close();
        }
    });

    test("list keeps the items without a due or a start day when asked, with the words and the limit", async () => {
        const db = openWorkDb(":memory:");
        try {
            const c = ctx(db);
            const session = sessionOf(c);
            const create = async (title: string) =>
                data(await write(c, { verb: "spot", title, type: "bug", fields: {} })).items[0].id;
            const planned = await create("planned login fix");
            const started = await create("started login fix");
            const loose = await create("loose login fix");
            const other = await create("loose search fix");
            db.run("UPDATE items SET fields = json_set(fields, '$.due', ?) WHERE id = ?", ["2026-02-01", planned]);
            db.run("UPDATE items SET fields = json_set(fields, '$.start', ?) WHERE id = ?", ["2026-01-20", started]);

            const refs = async (params: { due?: "none" | "any"; start?: "none" | "any"; q?: string; limit?: number }) =>
                workMethods.list.result.parse(data(await callWork("list", params, session))).map((row) => row.ref);
            expect(await refs({ due: "none" })).toEqual([started, loose, other]);
            expect(await refs({ due: "any" })).toEqual([planned]);
            expect(await refs({ start: "none" })).toEqual([planned, loose, other]);
            expect(await refs({ start: "any" })).toEqual([started]);
            expect(await refs({ due: "none", q: "login" })).toEqual([started, loose]);
            expect(await refs({ due: "none", start: "none", limit: 1 })).toEqual([loose]);

            // count (w_5spr2xrb) answers how many rows a list with the same filters gives, with no page.
            const count = async (params: { due?: "none" | "any"; start?: "none" | "any"; q?: string }) =>
                workMethods.count.result.parse(data(await callWork("count", params, session))).count;
            expect(await count({ due: "none" })).toBe(3);
            expect(await count({ due: "none", q: "login" })).toBe(2);
            expect(await count({ due: "none", start: "none" })).toBe(2);
            expect(await count({ q: "nothing like this" })).toBe(0);
        } finally {
            db.close();
        }
    });

    test("worker me is this session for an agent, and every item an owner worked last for an owner at a surface", async () => {
        const db = openWorkDb(":memory:");
        try {
            const agent = ctx(db);
            const owner: WorkContext = {
                ...agent,
                actor: { ...agent.actor, kind: "owner", harness: "hub", sessionId: null },
            };
            const create = async (title: string) =>
                data(await write(agent, { verb: "spot", title, type: "bug", fields: {} })).items[0].id;
            const agents = await create("the agent's");
            const owners = data(await write(agent, { verb: "add", title: "the owner's", type: "task" })).items[0].id;
            await create("nobody's");
            data(await write(agent, { verb: "finish", ref: agents, proof: "p", commits: ["abc1234"] }));
            data(await write(owner, { verb: "claim", ref: owners }));

            const mine = async (c: WorkContext, state?: ("active" | "done")[]) =>
                workMethods.list.result
                    .parse(data(await callWork("list", { worker: "me", ...(state ? { state } : {}) }, sessionOf(c))))
                    .map((row) => row.ref);
            expect(await mine(owner)).toEqual([owners]);
            expect(await mine(owner, ["active"])).toEqual([owners]);
            expect(await mine(agent)).toEqual([agents]);
            expect(await mine(agent, ["active"])).toEqual([]);

            const outline = workMethods.outline.result.parse(
                data(await callWork("outline", { worker: "me", closed: true }, sessionOf(owner)))
            );
            expect(outline.nodes.filter((node) => node.match).map((node) => node.ref)).toEqual([owners]);
        } finally {
            db.close();
        }
    });
});

describe("the maker and the newest pointer of an outline node", () => {
    test("both pass the wire schema, which drops a key it does not name", async () => {
        const db = openWorkDb(":memory:");
        try {
            const fixture = ctx(db);
            const add = (id: string) =>
                applyChange(db, {
                    v: 1,
                    item: asItemId(id),
                    actor: fixture.actor,
                    ts: "2026-11-19T06:00:00.000Z",
                    origin: { via: "local" },
                    kind: "created",
                    payload: { title: id, project: "App", type: "task", state: "open", tags: [], fields: {} },
                });
            add("w_pointed1");
            add("w_plain001");

            for (const [minute, target] of ["src/old.ts", "src/new.ts"].entries()) {
                applyChange(db, {
                    v: 1,
                    item: asItemId("w_pointed1"),
                    actor: fixture.actor,
                    ts: `2026-11-19T06:0${minute + 1}:00.000Z`,
                    origin: { via: "local" },
                    kind: "pointed",
                    payload: { pointer: { kind: "file", target } },
                });
            }

            const outlined = workMethods.outline.result.parse(
                data(await callWork("outline", { project: "App" }, sessionOf(fixture)))
            );
            const byRef = new Map(outlined.nodes.map((node) => [node.ref, node]));
            expect(byRef.get("w_pointed1")).toMatchObject({
                maker: "claude s1",
                pointer: { kind: "file", target: "src/new.ts" },
            });
            expect(byRef.get("w_plain001")?.maker).toBe("claude s1");
            expect(byRef.get("w_plain001")?.pointer).toBeUndefined();
        } finally {
            db.close();
        }
    });
});

describe("waits and close checks through the method table (WorkWaitsTriggers P2)", () => {
    test("a wait takes an item off ready, list finds it by who without case, and clearing it makes it ready again", async () => {
        const db = openWorkDb(":memory:");
        try {
            const session = sessionOf(ctx(db));
            const added = data(
                await callWork(
                    "add",
                    {
                        title: "Card icon",
                        type: "task",
                        waitingFor: "UX",
                        closeCheck: "the icon matches the design",
                        closeCheckCommand: "bun run test",
                    },
                    session
                )
            ) as WriteData;
            const ref = added.items[0].id;
            data(await callWork("add", { title: "Banner text", type: "task" }, session));
            const list = async (params: Record<string, unknown>) =>
                workMethods.list.result.parse(
                    data(await callWork("list", { project: "App", fields: ["ref", "waiting"], ...params }, session))
                );

            const found = await list({ waitingFor: "ux" });
            expect(found).toEqual([{ ref, waiting: { who: "UX", what: "answer", since: expect.any(String) } }]);
            expect(workFormatters().list.text(found, { tty: false, width: 120 })).toEqual([
                `{"ref":"${ref}","waiting":"UX · answer"}`,
            ]);
            expect((await list({ waitingFor: "none" })).map((row) => row.ref)).not.toContain(ref);
            expect(await list({ waitingFor: "any", waitingWhat: ["review"] })).toEqual([]);
            expect((await list({ ready: true })).map((row) => row.ref)).not.toContain(ref);

            const outlined = workMethods.outline.result.parse(
                data(await callWork("outline", { project: "App" }, session))
            );
            expect(outlined.nodes.find((node) => node.ref === ref)).toMatchObject({
                ready: false,
                waiting: { who: "UX", what: "answer" },
            });
            const counted = workMethods.facets.result.parse(
                data(await callWork("facets", { project: "App" }, session))
            );
            expect(counted.waiting).toEqual({ UX: 1 });

            const shown = data(await callWork("show", { ref }, session)) as ShowResult;
            const text = workFormatters().show.text(shown, { tty: false, width: 120 });
            expect(text).toContain(
                `Waiting for: UX · answer · since ${shown.item.fields.waitingFor?.since.slice(0, 10)}`
            );
            expect(text).toContain("  $ bun run test");

            const refused = await callWork("finish", { ref }, session);
            expect(refused.ok).toBe(false);
            expect(refused.diagnostics[0]).toMatchObject({
                code: "PROOF_REQUIRED",
                data: { closeCheck: { text: "the icon matches the design", command: "bun run test" } },
            });
            expect(refused.next[0].call).toEqual({
                method: "finish",
                params: { ref, proof: "<the command, where it ran, the commit>" },
            });

            data(await callWork("edit", { ref, waitingFor: null }, session));
            expect((await list({ ready: true })).map((row) => row.ref)).toContain(ref);
            expect(await list({ waitingFor: "any" })).toEqual([]);
        } finally {
            db.close();
        }
    });
});

describe("sessions names the sessions of the store and of the machine (work UX round 4, point 12)", () => {
    const NOW = "2026-12-15T12:00:00.000Z";
    const at = (offsetMs: number) => Date.parse(NOW) + offsetMs;

    function agentAt(
        db: ReturnType<typeof openWorkDb>,
        sessionId: string,
        title: string | null,
        now = NOW
    ): WorkContext {
        const base = ctx(db);
        return {
            ...base,
            actor: {
                ...base.actor,
                harness: "claude-code",
                sessionId,
                sessionTitle: title,
                model: title ? "model-a" : null,
            },
            now: () => now,
        };
    }

    function indexOf(rows: IndexedSession[]): SessionIndex {
        return {
            recent: ({ since, limit }) => rows.filter((row) => row.lastAt >= since).slice(0, limit),
            named: (sessions) =>
                new Map(
                    rows
                        .filter((row) => sessions.some((session) => session.sessionId === row.sessionId))
                        .map((row) => [row.sessionId, row])
                ),
        };
    }

    const sessionsOf = async (params: Record<string, unknown>, session: WorkSession) =>
        workMethods.sessions.result.parse(data(await callWork("sessions", params, session)));

    const INDEX: IndexedSession[] = [
        {
            sessionId: "s-titled",
            harness: "claude-code",
            title: "a title the index keeps",
            project: "atlas-web",
            lastAt: at(-60_000),
        },
        {
            sessionId: "s-plain",
            harness: "claude-code",
            title: "billing cleanup",
            project: "atlas-web",
            lastAt: at(-60_000),
        },
        {
            sessionId: "s-machine",
            harness: "codex",
            title: "nightly sweep",
            project: "atlas-web",
            lastAt: at(-120_000),
        },
        { sessionId: "s-old", harness: "codex", title: "an old run", project: null, lastAt: at(-48 * 3_600_000) },
    ];

    test("the stamp's title wins, the index names a stamp without one, and a session nobody runs is not live", async () => {
        const db = openWorkDb(":memory:");

        try {
            const titled = agentAt(db, "s-titled", "atlas-web fixes");
            const plain = agentAt(db, "s-plain", null);
            const gone = agentAt(db, "s-gone", null);
            const claimed = async (c: WorkContext, title: string) => {
                const id = data(await write(c, { verb: "add", title, type: "task" })).items[0].id;
                data(await write(c, { verb: "claim", ref: id }));
                return id;
            };
            await claimed(titled, "first");
            await claimed(plain, "second");
            const third = await claimed(gone, "third");
            data(await callWork("edit", { ref: third, assignee: "s-titled" }, sessionOf(gone)));
            const probed: string[] = [];
            const session: WorkSession = {
                ...sessionOf(titled),
                alive: async (sessionId) => {
                    probed.push(sessionId);
                    return sessionId !== "s-gone";
                },
                sessionIndex: indexOf(INDEX),
                // T3 Code runs the machine's Codex session in a thread of its own name (w_kyrht81c).
                threadTitles: async (ids) =>
                    new Map(ids.filter((id) => id === "s-machine").map((id) => [id, "Nightly sweep thread"])),
            };

            const all = await sessionsOf({}, session);
            const row = (id: string) => all.sessions.find((entry) => entry.sessionId === id);
            expect(row("s-titled")).toMatchObject({
                title: "atlas-web fixes",
                model: "model-a",
                live: true,
                items: 2,
                projects: ["App"],
            });
            expect(row("s-plain")).toMatchObject({
                title: "billing cleanup",
                project: "atlas-web",
                live: true,
                items: 1,
            });
            expect(row("s-gone")).toMatchObject({ title: null, live: false, items: 1 });
            expect(row("s-machine")).toMatchObject({
                title: "Nightly sweep thread",
                harness: "codex",
                live: true,
                items: 0,
            });
            expect(row("s-titled")?.harnessLabel).toBeTruthy();
            expect(row("s-old")).toBeUndefined();
            expect(all.sessions.at(-1)?.sessionId).toBe("s-gone");
            expect([...probed].sort()).toEqual(["s-gone", "s-machine", "s-plain", "s-titled"]);
            expect(all.truncated).toBe(false);

            const live = await sessionsOf({ live: true }, session);
            expect(live.sessions.map((entry) => entry.sessionId)).not.toContain("s-gone");
            expect((await sessionsOf({ q: "BILLING" }, session)).sessions.map((entry) => entry.sessionId)).toEqual([
                "s-plain",
            ]);
            expect(await sessionsOf({ limit: 2 }, session)).toMatchObject({ truncated: true });
        } finally {
            db.close();
        }
    });

    test("a session the store names outside the window is named but never probed, and a broken index is not fatal", async () => {
        const db = openWorkDb(":memory:");

        try {
            const old = agentAt(db, "s-weeks", "an old fix", "2026-11-20T09:00:00.000Z");
            data(await write(old, { verb: "add", title: "old work", type: "task" }));
            const probed: string[] = [];
            const session: WorkSession = {
                ...sessionOf(agentAt(db, "s-now", null)),
                alive: async (sessionId) => {
                    probed.push(sessionId);
                    return true;
                },
                sessionIndex: {
                    recent: () => {
                        throw new Error("the index is locked");
                    },
                    named: () => new Map(),
                },
            };

            const reply = await sessionsOf({}, session);
            expect(reply.sessions).toEqual([
                expect.objectContaining({ sessionId: "s-weeks", title: "an old fix", live: null, items: 1 }),
            ]);
            expect(probed).toEqual([]);
        } finally {
            db.close();
        }
    });
});

test("a connector's key cannot write terminal controls into the pairing line", () => {
    const pairing: Pairing = {
        item: asItemId("w_a"),
        connector: "tracker",
        remoteKey: "1\u001b[2J\n2",
        born: "remote",
        origin: originFor("remote"),
        state: "in-sync",
        updatedTs: "2026-12-22T08:00:00.000Z",
    };
    const push = { pushed: 0, held: 0, failed: 0, drift: 0, cursor: 0 };
    const [line] = workFormatters().pair.text({ pairing, push }, { tty: false, width: 120 });
    expect(line).toBe("w_a  tracker  1\\u001b[2J\\u000a2");
});

test("a list row cannot write terminal controls through its pairing", () => {
    const lines = workFormatters().list.text(
        [
            {
                ref: "w_a",
                state: "ready",
                type: "task",
                title: "Ship it",
                project: "log",
                pairings: [{ connector: "tr\u001b]0;x", remoteKey: "1\u001b[2J", state: "held", note: "no\u001b[31m" }],
            },
        ],
        { tty: false, width: 120 }
    );
    expect(lines[1]).toBe("    tr\\u001b]0;x 1\\u001b[2J  held: no\\u001b[31m");
});

test("people, connector, about and outside lines carry no terminal controls from a stored or outside text", () => {
    const formatters = workFormatters();
    const shape = { tty: false, width: 120 };
    const person = {
        id: "p_1",
        handle: "alice\u001b[2J",
        name: "Alice\u0007",
        access: "member",
        createdTs: "2026-12-01T00:00:00.000Z",
        revokedTs: null,
    };
    const lines = [
        ...formatters.people.text({ people: [person] } as never, shape),
        ...formatters.connectorShow.text(
            {
                enabled: true,
                status: "ok\u001b]0;x\u0007",
                ways: [{ id: "api", label: "API\u001b[1m", detail: "d\u001b[0m", ready: true, inUse: true, needs: [] }],
                settings: {},
            } as never,
            shape
        ),
        ...formatters.connectorCheck.text(
            { way: "api", enabled: true, status: "ok", reached: "Task\u001b[2J" } as never,
            shape
        ),
        ...formatters.about.text(
            {
                api: 1,
                store: { kind: "server", url: "https://example.com/\u001b[2J" },
                person: { handle: "bob\u001b[2J", access: "admin" },
                cannot: { mcp: "no\u001b[2J" },
                refused: {},
            } as never,
            shape
        ),
        ...formatters.outside.text(
            {
                pairings: [
                    {
                        connector: "tracker",
                        remoteKey: "1\u001b[2J",
                        fetchedTs: "2026-12-01T00:00:00.000Z",
                        remote: { remoteKey: "1", title: "Task\u001b[2J" },
                        url: "https://example.com/\u001b[2J",
                    },
                ],
            } as never,
            shape
        ),
    ];
    expect(lines.length).toBeGreaterThan(5);

    for (const line of lines) {
        const controls = [...line].filter((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
        expect(controls).toEqual([]);
    }
});
