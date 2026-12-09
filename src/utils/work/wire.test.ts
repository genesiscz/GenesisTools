import { describe, expect, test } from "bun:test";
import { SafeJSON } from "@genesiscz/utils/json";
import type { Reply } from "@genesiscz/utils/output/reply";
import { workMethods } from "./api";
import { originFor, type Pairing } from "./connectors/types";
import { workFormatters } from "./formatters";
import { callWork, type WorkSession } from "./handlers";
import { mirrorSessionTodos } from "./legacy/session-todos";
import type { Actor } from "./model/item";
import type { ShowResult } from "./read";
import { resolveWorkRules } from "./rules/resolve";
import { type WorkContext, type WriteData, write } from "./service";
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
                    rules: { connectors: { tracker: { enabled: true, settings: { server: "Issue desk" } } } },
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
                { connector: "tracker", displayName: "Issue desk", enabled: true, remoteKey: "EP-1", state: "in-sync" },
            ]);
            expect(tree.containers[0].members[0].pairings).toEqual([
                {
                    connector: "tracker",
                    displayName: "Issue desk",
                    enabled: true,
                    remoteKey: "TK-2",
                    state: "drift",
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
                    driftDirection: "remote",
                    note: "changed outside, owned here: state",
                },
            ]);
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
