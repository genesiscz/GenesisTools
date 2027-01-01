import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { executeHandoffActions, getHandoff, type HandoffDeps, postHandoff } from "@app/handoff/executor";
import { byFor, freshEnv, type TestEnv } from "@app/handoff/test-utils";
import { getConfigPath, getTask } from "@genesiscz/utils/daemon/config";
import { unregisterTask } from "@genesiscz/utils/daemon/register";
import { env as processEnv } from "@genesiscz/utils/env";
import { workIntegrationUseCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import {
    _resetMasterKeyProviders,
    _resetSecretsForTest,
    _setMasterKeyProvidersForTest,
} from "@genesiscz/utils/security";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { workMethods } from "@genesiscz/utils/work/api";
import { changeSummary } from "@genesiscz/utils/work/changes";
import { originFor } from "@genesiscz/utils/work/connectors/types";
import { callWork, type WorkSession } from "@genesiscz/utils/work/handlers";
import { parityOf } from "@genesiscz/utils/work/legacy/shadow";
import { type Actor, asItemId, type Item } from "@genesiscz/utils/work/model/item";
import { notifyActionOf } from "@genesiscz/utils/work/notify";
import type { SessionDelivery } from "@genesiscz/utils/work/ports";
import { listItems, type ShowResult, showItem } from "@genesiscz/utils/work/read";
import { reopen } from "@genesiscz/utils/work/reopen";
import { projectRuleLoader, readWorkConfig, setWorkConfigValue } from "@genesiscz/utils/work/rules/load";
import { type WorkContext, write } from "@genesiscz/utils/work/service";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { journalHead } from "@genesiscz/utils/work/store/rows";
import { sqlView } from "@genesiscz/utils/work/store/view";
import type { Facets, OutlineResult } from "@genesiscz/utils/work/tree";
import { legacyHandoffs } from "./adapters";
import { ownerAtSurface } from "./adapters/actor";
import { openLegacySource } from "./adapters/legacy-source";
import { BATCH_CALLS, BATCH_EXAMPLE, batchVerbs } from "./commands/batch-help";
import {
    closeCheckFacts,
    closeCheckRunPolicy,
    configSetReply,
    type FinishIo,
    prepareFinish,
    registerWorkCommands,
} from "./commands/register";
import { connectorPort, syncNeededAfter } from "./connectors";
import {
    apiDoor,
    createArgs,
    factsOfPatch,
    hasLink,
    isUntouchedRender,
    linkKeyOf,
    linksOf,
    localTypeOf,
    mcpDoor,
    outsideFacts,
    outsideType,
    pacedCall,
    patchOf,
    rateLimitPause,
    readTasks,
    remoteOf,
    syncLinks,
    trackerConnector,
    trackerFacts,
    trackerSettings,
    typeLabels,
    updateArgs,
    VitrinkaApiClient,
} from "./connectors/tracker";
import { mcpTransportWith } from "./connectors/tracker/mcp";
import { retryAfterSeconds } from "./connectors/tracker/vitrinka-api";
import { apiTokenPath, saveApiDoor } from "./lib/connector-setup";
import { TRIGGER_TASK_NAME, triggerPort } from "./triggers";

const actor: Actor = {
    kind: "agent",
    harness: "claude-code",
    sessionId: "sess-a",
    sessionTitle: "session a",
    model: null,
    host: null,
    subagentId: null,
    project: "TestProj",
    repoRoot: null,
    branch: null,
    commitSha: null,
};

const delivery: SessionDelivery = {
    async place() {
        return { label: "pane", live: true };
    },
    async deliver() {
        return { outcome: "delivered", to: null, at: "2026-11-17T20:00:00.000Z" };
    },
};

let env: TestEnv;
let deps: HandoffDeps;
let db: Database;

function ctx(over: HandoffDeps = deps): WorkContext {
    return { db, actor, project: "TestProj", ports: { legacy: legacyHandoffs(over), delivery } };
}

function parity(): string[] {
    const source = openLegacySource({ catchUp: false, dbPath: env.dbPath });

    try {
        return source
            .handoffs()
            .flatMap((h) => parityOf(db, h).map((d) => `${d.handoff}${d.slot ? `:${d.slot}` : ""} ${d.what}`));
    } finally {
        source.close();
    }
}

beforeEach(() => {
    env = freshEnv();
    deps = env.depsFor(byFor("sess-a", "session a"));
    db = openWorkDb(env.dbPath);
});

afterEach(() => {
    db.close();
});

async function spot(title: string): Promise<string> {
    const reply = await write(ctx(), { verb: "spot", title, type: "bug", fields: {} });
    return reply.ok ? reply.data.items[0].id : "";
}

test("an App write schedules sync when it changes an item in Other with a connector enabled", async () => {
    const configPath = join(makeTempDir("work-sync-"), "config.json");
    const set = await setWorkConfigValue({
        configPath,
        path: "projects.Other.rules.connectors.reminders.enabled",
        value: true,
    });
    expect(set.ok).toBe(true);
    const app = { ...ctx(), project: "App", actor: { ...actor, project: "App" } };
    const other = await write({ ...app, project: "Other" }, { verb: "add", type: "task", title: "other task" });

    if (!other.ok) {
        throw new Error("could not create the task in Other");
    }

    const loadRules = projectRuleLoader({ project: "App", configPath });
    const sync = connectorPort(db, loadRules).syncDeps();
    const seq = journalHead(db);
    const spotted = await write(app, { verb: "spot", type: "bug", title: "app bug", fields: {} });
    expect(spotted.ok).toBe(true);
    expect(journalHead(db)).toBeGreaterThan(seq);
    expect(await syncNeededAfter({ ...sync, seq })).toBe(false);
    await write(app, { verb: "comment", ref: other.data.items[0].id, text: "changed from App" });
    expect(await syncNeededAfter({ ...sync, seq })).toBe(true);
});

describe("one store (P6)", () => {
    test("handoff preview reads a WAL-backed model without adding a journal entry", async () => {
        const posted = postHandoff({ title: "Fixture", tasks: [{ text: "Read" }] }, deps);
        const before = journalHead(db);

        const preview = await write(
            ctx(),
            { verb: "add", type: "task", title: "New task", under: posted.handoff.id },
            {
                dryRun: true,
            }
        );

        expect(preview.ok).toBe(true);
        expect(journalHead(db)).toBe(before);
        expect(getHandoff({ id: posted.handoff.id }, deps).handoff.tasks.map((task) => task.text)).toEqual(["Read"]);
    });

    test("a refused handoff action rolls back its Work item on the same database", async () => {
        const posted = postHandoff({ title: "Fixture", tasks: [{ text: "Read" }] }, deps);
        executeHandoffActions(
            { id: posted.handoff.id, actions: [{ action: "cancel_handoff", reason: "Stopped" }] },
            deps
        );
        const before = journalHead(db);

        const result = await write(ctx(), {
            verb: "add",
            type: "task",
            title: "Refused task",
            under: posted.handoff.id,
        });

        expect(result.ok).toBe(false);
        expect(journalHead(db)).toBe(before);
        expect(getHandoff({ id: posted.handoff.id }, deps).handoff.status).toBe("cancelled");
    });

    test("a post and a tick fold the handoff and its items in one write; parity holds", () => {
        const posted = postHandoff({ title: "h", tasks: [{ text: "one" }, { text: "two" }] }, deps);
        const id = posted.handoff.id;
        executeHandoffActions(
            {
                id,
                actions: [
                    "claim",
                    { action: "check_task", taskId: "t1", proof: { answer: "ok", commitIds: ["abc1234"] } },
                ],
            },
            deps
        );

        expect(showItem(db, id)?.item.state).toBe("active");
        expect(showItem(db, `${id}:t1`)?.item.state).toBe("done");
        expect(showItem(db, `${id}:t2`)?.item.state).toBe("open");
        const members = listItems(db, { under: id });
        expect(members.ok && members.rows.map((r) => r.slot)).toEqual(["t1", "t2"]);
        expect(parity()).toEqual([]);
    });

    test("handoff --from gives one handoff and keeps two items", async () => {
        const a = await spot("first");
        const b = await spot("second");
        const reply = await write(ctx(), { verb: "handoff", title: "follow-up", from: [a, b] });
        expect(reply.ok).toBe(true);
        const handoff = reply.ok ? (reply.data.handoff ?? "") : "";
        expect(handoff).toMatch(/^h_/);

        const work = listItems(db, { types: ["bug", "task"] });
        expect(work.ok && work.rows.map((r) => r.ref).sort()).toEqual([a, b].sort());
        const members = listItems(db, { under: handoff });
        expect(members.ok && members.rows.map((r) => r.ref)).toEqual([a, b]);
        expect(getHandoff({ id: handoff }, deps).handoff.tasks.map((t) => t.text)).toEqual(["first", "second"]);
        expect(parity()).toEqual([]);
    });

    test("a posted or added task keeps its plan on its item; a wrong day or hours is refused (w_otrhv5dg)", () => {
        const posted = postHandoff(
            { title: "planned", tasks: [{ text: "one", due: "2026-12-20", estimate: 2 }, { text: "two" }] },
            deps
        );
        const id = posted.handoff.id;
        expect(showItem(db, `${id}:t1`)?.item.fields).toMatchObject({ due: "2026-12-20", estimate: 2 });
        expect(showItem(db, `${id}:t2`)?.item.fields.due).toBeUndefined();

        executeHandoffActions(
            { id, actions: [{ action: "add_tasks", tasks: [{ text: "three", start: "2026-12-18" }] }] },
            deps
        );
        expect(showItem(db, `${id}:t3`)?.item.fields.start).toBe("2026-12-18");

        const refused = executeHandoffActions(
            { id, actions: [{ action: "add_tasks", tasks: [{ text: "four", due: "2026-02-30" }] }] },
            deps
        );
        expect(refused.results[0]).toMatchObject({ ok: false });
        expect(refused.results[0].error).toContain("due takes a day as YYYY-MM-DD");
        expect(() => postHandoff({ title: "bad", tasks: [{ text: "x", estimate: -1 }] }, deps)).toThrow(
            /estimate takes hours/
        );
        expect(parity()).toEqual([]);
    });

    test("handoff --from gives each task the plan it lacks and says which kept their own (w_otrhv5dg)", async () => {
        const a = await spot("first");
        const b = await spot("second");
        await write(ctx(), { verb: "edit", ref: b, fields: { due: "2026-12-18" } });
        const reply = await write(ctx(), {
            verb: "handoff",
            title: "planned follow-up",
            from: [a, b],
            plan: { due: "2026-12-20", estimate: 3 },
        });
        expect(reply.ok).toBe(true);
        expect(showItem(db, a)?.item.fields).toMatchObject({ due: "2026-12-20", estimate: 3 });
        expect(showItem(db, b)?.item.fields).toMatchObject({ due: "2026-12-18", estimate: 3 });
        expect(reply.diagnostics.map((d) => `${d.code} ${d.message}`)).toEqual([
            `PLAN_KEPT ${b} keeps its own due day 2026-12-18.`,
        ]);
    });

    test("finish and reopen of a member go through the old log and come back through the hook", async () => {
        const a = await spot("member");
        const made = await write(ctx(), { verb: "handoff", title: "h", from: [a] });
        const handoff = made.ok ? (made.data.handoff ?? "") : "";

        const finished = await write(ctx(), {
            verb: "finish",
            ref: `${handoff}:t1`,
            proof: "bun run test, Mac, abc1234",
        });
        expect(finished.ok && finished.data.items[0].state).toBe("done");
        expect(getHandoff({ id: handoff }, deps).handoff.tasks[0].checked).toBe(true);

        const reopened = await reopen(ctx(), { ref: a, why: "still wrong" });
        expect(reopened.ok && reopened.data.item.state).toBe("reopened");
        expect(reopened.ok && reopened.data.receipt?.outcome).toBe("delivered");
        expect(getHandoff({ id: handoff }, deps).handoff.tasks[0].checked).toBe(false);
        expect(
            showItem(db, a)?.log.some(
                (c) => c.kind === "commented" && String((c.payload as { text: string }).text).includes("still wrong")
            )
        ).toBe(true);
        expect(parity()).toEqual([]);
    });
});

describe("doors", () => {
    test("a routine shows and says nothing from a sandbox home", async () => {
        const { channel } = await import("./routines/port");
        const message = { title: "Today", markdown: "", plain: "send the offer" };
        await expect(channel("say", () => true)(message)).rejects.toThrow("sandbox home");
    });

    test("a sandbox calendar gives only the events that overlap the asked range", async () => {
        const { routinePort } = await import("./routines/port");
        const event = (title: string, start: string, end: string) => ({ title, start, end, calendar: "Work" });
        await Bun.write(
            genesisToolsDir("work", "calendar-fixture.json"),
            SafeJSON.stringify([
                event("before", "2027-01-04T09:00:00Z", "2027-01-04T10:00:00Z"),
                event("spans the start", "2027-01-10T23:00:00Z", "2027-01-11T01:00:00Z"),
                event("inside", "2027-01-11T09:00:00Z", "2027-01-11T10:00:00Z"),
                event("after", "2027-01-18T09:00:00Z", "2027-01-18T10:00:00Z"),
            ])
        );

        const read = await routinePort().meetings(new Date("2027-01-11T00:00:00Z"), new Date("2027-01-12T00:00:00Z"));

        expect(read.ok && read.meetings.map(({ title }) => title)).toEqual(["spans the start", "inside"]);
    });

    test("the week page is given only while something serves the port of the work web", async () => {
        const { routinePort } = await import("./routines/port");
        const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
        const port = String(server.port);

        await processEnv.testing.withOverrides({ WORK_UI_PORT: port }, async () => {
            expect(await routinePort().page?.("week")).toBe(`http://127.0.0.1:${port}/week`);
            await server.stop(true);
            expect(await routinePort().page?.("week")).toBeNull();
        });
    });

    test("work_spot and work_list answer through the MCP tool group, and work.list through the REPL toolset", async () => {
        const { toolGroup } = await import("./mcp/genesis-tools");
        const group = toolGroup();
        expect(Object.keys(group.entries).sort()).toEqual([
            // Hosted mode (w_ht2rt8jm): the reads of the store's host, its people and its connections.
            "work_about",
            // Who can start on an item, and what was started: a read and so its own tool.
            "work_agents",
            "work_aiUsage",
            "work_changes",
            "work_config",
            "work_connectorCheck",
            "work_connectorShow",
            "work_context",
            // w_5spr2xrb: how many items match the filters of list, a read and so its own tool.
            "work_count",
            "work_facets",
            // What the integrations of this Mac read and when: a read and so its own tool.
            "work_integrations",
            "work_list",
            "work_myGet",
            // How a path of this Mac opens from a link (ADR 0061): a read and so its own tool.
            "work_openers",
            // What went out or waits for a yes: a read and so its own tool.
            "work_outbox",
            // It sends what the owner said yes to, and that cannot be undone: a tool of its own.
            "work_outboxRun",
            "work_outline",
            "work_outside",
            "work_people",
            "work_projects",
            "work_readers",
            "work_reminderDraft",
            "work_reopen",
            // It sends a comment outside, and that cannot be undone: a tool of its own.
            "work_reply",
            // What is told to the owner and when: a read and so its own tool.
            "work_routines",
            // Round 4 (point 12): the sessions by name, a read and so its own tool.
            "work_sessions",
            "work_show",
            "work_spot",
            // Sprints (w_jdvvcrif): a read method is its own tool.
            "work_sprints",
            "work_tags",
            "work_tree",
            "work_triage",
            "work_triggers",
            "work_uiGet",
            "work_waits",
            "work_watching",
            "work_week",
            "work_write",
        ]);
        const spotted = await group.entries.work_spot.handler({
            title: "seen through mcp",
            type: "bug",
            during: "none",
        });
        expect(typeof spotted === "string" ? spotted : spotted.text).toContain("NOT_FOUND");
        const listed = await group.entries.work_list.handler({ type: ["bug"] });
        expect(typeof listed === "string" ? listed : listed.structuredContent).toMatchObject({
            ok: true,
            verb: "list",
        });

        // Whoever the client is, a model calls: it turns nothing on without the owner's words.
        const wish = { integration: "github", enabled: true, project: "Shop" };
        const used = await group.entries.work_write.handler({ method: "integrationUse", params: wish });
        expect(typeof used === "string" ? used : used.text).toContain("OWNER_REQUIRED");

        const { WorkToolset } = await import("@app/node-repl/lib/toolsets/work");
        const globals = await new WorkToolset().bootstrap();
        const work = globals.work as Record<
            string,
            (p: Record<string, unknown>) => Promise<{ ok: boolean; verb: string }>
        >;
        expect(await work.list({ limit: 1 })).toMatchObject({ ok: true, verb: "list" });
    });

    test("confirm and the list filters of the owner's wait answer through the method table (P18)", async () => {
        const spotted = await write(ctx(), { verb: "spot", title: "an idea", type: "idea", fields: {} });
        const id = spotted.ok ? spotted.data.items[0].id : "";
        await write(ctx(), { verb: "finish", ref: id, proof: "done here" });
        const session = (who: Actor): WorkSession => ({
            ctx: { ...ctx(), actor: who },
            call: {},
            alive: async () => null,
            context: async () => {
                throw new Error("a list and a confirm need no context report");
            },
        });

        for (const params of [{ state: ["fixed"] }, { tag: "awaits-owner" }]) {
            expect(await callWork("list", params, session(actor))).toMatchObject({
                ok: true,
                data: [{ ref: id, state: "fixed" }],
            });
        }

        expect(await callWork("confirm", { refs: [id] }, session({ ...actor, kind: "owner" }))).toMatchObject({
            ok: true,
            data: { items: [{ id, state: "done" }] },
        });
        expect(await callWork("list", { tag: "awaits-owner" }, session(actor))).toMatchObject({ ok: true, data: [] });
    });
});

describe("the tree through the doors (Tools Work Web P3)", () => {
    function session(): WorkSession {
        return {
            ctx: ctx(),
            call: {},
            alive: async () => null,
            context: async () => {
                throw new Error("these calls need no context report");
            },
        };
    }

    async function call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        const reply = await callWork(method, params, session());

        if (!reply.ok) {
            throw new Error(reply.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; "));
        }

        return reply.data as T;
    }

    test("edit sets and clears the text, the acceptance and the tags; show carries the pairings", async () => {
        const made = (await call<{ items: Item[] }>("add", { title: "texts", type: "task" })).items[0].id as string;

        await call("edit", {
            ref: made,
            body: "# Why\nit matters",
            acceptance: "it works",
            tags: [" web ", "ui", "web", ""],
        });
        let shown = await call<ShowResult>("show", { ref: made });
        expect(shown.item).toMatchObject({ body: "# Why\nit matters", acceptance: "it works", tags: ["web", "ui"] });
        expect(shown.pairings).toBeUndefined();

        await call("edit", { ref: made, body: null, acceptance: "", tags: [] });
        shown = await call<ShowResult>("show", { ref: made });
        expect(shown.item.body).toBeUndefined();
        expect(shown.item.acceptance).toBeUndefined();
        expect(shown.item.tags).toEqual([]);
        const same = await callWork("edit", { ref: made, tags: [] }, session());
        expect(same.ok && same.receipt?.changes.length).toBe(0);

        db.run(
            "INSERT INTO pairings (item, connector, remote_key, born, origin, state, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [made, "tracker", "4242", "local", "{}", "in-sync", "2026-12-07T12:00:00.000Z"]
        );
        shown = await call<ShowResult>("show", { ref: made });
        expect(shown.pairings).toMatchObject([{ connector: "tracker", remoteKey: "4242", state: "in-sync" }]);
    });

    test("add, move, edit, outline, list, show and facets read and write one tree", async () => {
        const made = async (title: string, more: Record<string, unknown> = {}) =>
            (await call<{ items: Item[] }>("add", { title, type: "task", ...more })).items[0].id as string;
        const epic = await made("epic", { type: "epic" });
        const a = await made("a", { parent: epic, due: "2026-12-24", estimate: 2 });
        const b = await made("b", { parent: a });
        const c = await made("c", { parent: epic });
        const refs = async () => (await call<OutlineResult>("outline", { root: epic })).nodes.map((node) => node.ref);

        const first = await call<OutlineResult>("outline", { root: epic });
        expect(first.nodes.map((node) => [node.ref, node.depth])).toEqual([
            [epic, 0],
            [a, 1],
            [b, 2],
            [c, 1],
        ]);
        expect(first.nodes[1]).toMatchObject({ due: "2026-12-24", estimate: 2, rollup: { total: 1, open: 1 } });
        expect(workMethods.outline.result.parse(first)).toEqual(first);

        await call("move", { ref: c, before: a });
        expect(await refs()).toEqual([epic, c, a, b]);
        const cycle = await callWork("move", { ref: epic, parent: b }, session());
        expect(cycle.ok).toBe(false);
        expect(cycle.diagnostics[0].code).toBe("PARENT_CYCLE");

        await call("move", { ref: b, parent: null });
        await call("edit", { ref: a, parent: null, due: null });
        const shown = await call<ShowResult>("show", { ref: a });
        expect(shown.ancestors).toEqual([]);
        expect(shown.item.fields).toEqual({ estimate: 2 });
        await call("edit", { ref: b, parent: a });
        expect((await call<ShowResult>("show", { ref: b })).ancestors.map((row) => row.ref)).toEqual([a]);
        expect((await call<ShowResult>("show", { ref: a })).children.map((row) => row.ref)).toEqual([b]);

        const rows = async (params: Record<string, unknown>) =>
            (await call<{ ref: string }[]>("list", params)).map((row) => row.ref);
        expect(await rows({ under: epic, deep: true })).toEqual([c]);
        expect(await rows({ under: a, deep: true })).toEqual([b]);
        expect(await rows({ top: true, project: "TestProj" })).toEqual([epic, a]);
        expect(await rows({ q: "epic" })).toEqual([epic]);
        expect(
            await call<unknown[]>("list", { under: epic, fields: ["ref", "parent", "children", "due", "tags"] })
        ).toEqual([{ ref: c, parent: epic, children: 0, tags: [] }]);

        const counted = await call<Facets>("facets", { project: "TestProj" });
        expect(counted).toMatchObject({ types: { epic: 1, task: 3 }, states: { open: 4 } });
        expect(workMethods.facets.result.parse(counted)).toEqual(counted);

        const bad = await callWork("add", { title: "x", type: "task", due: "24.12." }, session());
        expect(bad.ok).toBe(false);
        expect(bad.diagnostics[0]).toMatchObject({ code: "INVALID_DATE", field: "due" });
    });
});

describe("write params and guards (UX round P2)", () => {
    function session(): WorkSession {
        return {
            ctx: ctx(),
            call: {},
            alive: async () => null,
            context: async () => {
                throw new Error("these calls need no context report");
            },
        };
    }

    async function call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        const reply = await callWork(method, params, session());

        if (!reply.ok) {
            throw new Error(reply.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; "));
        }

        return reply.data as T;
    }

    async function add(params: Record<string, unknown>): Promise<Item> {
        return (await call<{ items: Item[] }>("add", { type: "task", ...params })).items[0];
    }

    test("spot takes a start, a due day and an estimate as add does, and refuses a day that is not one (w_otrhv5dg)", async () => {
        // A spot with --during reads no session context, which this test has none of.
        const seenIn = await add({ title: "the task it was seen in" });
        const made = (
            await call<{ items: Item[] }>("spot", {
                title: "planned spot",
                type: "bug",
                start: "2026-12-16",
                due: "2026-12-20",
                estimate: 1.5,
                during: seenIn.id,
            })
        ).items[0];
        expect(made.fields).toMatchObject({ start: "2026-12-16", due: "2026-12-20", estimate: 1.5 });

        const refused = await callWork("spot", { title: "bad day", type: "bug", due: "2026-02-30" }, session());
        expect(refused.ok).toBe(false);
        expect(refused.diagnostics[0]?.code).toBe("INVALID_DATE");
    });

    test("add takes the severity, the tags and the spotted fields; edit clears one with null", async () => {
        const made = await add({
            title: "spotted fields",
            type: "bug",
            severity: "high",
            tags: ["perf"],
            where: "src/a.ts:3",
            why: "it is slow",
            userSees: "a spinner",
            measured: "4 s, target 1 s",
            production: true,
        });
        expect(made).toMatchObject({
            severity: "high",
            tags: ["perf"],
            fields: {
                where: "src/a.ts:3",
                why: "it is slow",
                userSees: "a spinner",
                measured: "4 s, target 1 s",
                production: true,
            },
        });

        await call("edit", { ref: made.id, where: null, severity: null, cost: "an hour" });
        const shown = showItem(db, made.id)?.item;
        expect(shown?.fields.where).toBeUndefined();
        expect(shown?.severity).toBeUndefined();
        expect(shown?.fields.cost).toBe("an hour");
    });

    test("a stale ifRev is refused with REV_CONFLICT, names the changed fields, and writes nothing", async () => {
        const made = await add({ title: "first" });
        const read = made.rev;
        await call("edit", { ref: made.id, title: "changed elsewhere" });
        const head = journalHead(db);

        const stale = await callWork("edit", { ref: made.id, title: "my draft", ifRev: read }, session());
        expect(stale).toMatchObject({
            ok: false,
            diagnostics: [{ code: "REV_CONFLICT", data: { rev: read + 1, fields: ["title"] } }],
        });
        expect(journalHead(db)).toBe(head);
        expect(showItem(db, made.id)?.item.title).toBe("changed elsewhere");

        const claimStale = await callWork("claim", { ref: made.id, ifRev: read }, session());
        expect(claimStale).toMatchObject({ ok: false, diagnostics: [{ code: "REV_CONFLICT" }] });
        expect(await call("edit", { ref: made.id, title: "my draft", ifRev: read + 1 })).toMatchObject({
            items: [{ title: "my draft" }],
        });
    });

    test("move --project carries the item and its whole subtree, and leaves a parent of the old project", async () => {
        const epic = await add({ title: "old epic", type: "epic" });
        const parent = await add({ title: "parent", parent: epic.id });
        const one = await add({ title: "one", parent: parent.id });
        const two = await add({ title: "two", parent: parent.id });

        await call("move", { ref: parent.id, project: "Other" });
        expect([parent, one, two, epic].map((item) => showItem(db, item.id)?.item.project)).toEqual([
            "Other",
            "Other",
            "Other",
            "TestProj",
        ]);
        expect(showItem(db, parent.id)?.ancestors).toEqual([]);
        expect(showItem(db, one.id)?.ancestors.map((row) => row.ref)).toEqual([parent.id]);
    });

    test("one edit of the title, the severity and the tags is one change; a start after the due day warns", async () => {
        const made = await add({ title: "several" });
        const head = journalHead(db);
        const reply = await callWork(
            "edit",
            { ref: made.id, title: "renamed", severity: "low", tags: ["ui"], start: "2026-12-20", due: "2026-12-10" },
            session()
        );
        expect(reply).toMatchObject({ ok: true, diagnostics: [{ code: "START_AFTER_DUE", field: "start" }] });
        expect(journalHead(db)).toBe(head + 1);
    });

    test("a param the schema lacks is dropped with a PARAM_IGNORED warning", async () => {
        const reply = await callWork("add", { title: "extra", type: "task", colour: "red" }, session());
        expect(reply).toMatchObject({
            ok: true,
            diagnostics: [{ code: "PARAM_IGNORED", severity: "warning", data: { keys: ["colour"] } }],
        });
    });

    test("one reopen writes its reason once", async () => {
        const made = await add({ title: "slow login" });
        await call("finish", { ref: made.id, proof: "bun run test, Mac, abc1234" });
        await call("reopen", { ref: made.id, why: "Login still takes 4 s", deliver: "never" });

        const log = showItem(db, made.id)?.log ?? [];
        expect(
            log.filter((change) => SafeJSON.stringify(change.payload).includes("Login still takes 4 s"))
        ).toHaveLength(1);
    });
});

describe("comments and watches (UX round P5)", () => {
    const other: Actor = { ...actor, sessionId: "sess-b", sessionTitle: "session b" };
    const owner: Actor = { ...actor, kind: "owner", harness: "web", sessionId: null, sessionTitle: null };

    function session(who: Actor = actor): WorkSession {
        return {
            ctx: { ...ctx(), actor: who },
            call: {},
            alive: async () => null,
            context: async () => {
                throw new Error("these calls need no context report");
            },
        };
    }

    async function call<T>(method: string, params: Record<string, unknown>, who: Actor = actor): Promise<T> {
        const reply = await callWork(method, params, session(who));

        if (!reply.ok) {
            throw new Error(reply.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; "));
        }

        return reply.data as T;
    }

    async function commented(): Promise<{ ref: string; comment: string }> {
        const made = (await call<{ items: Item[] }>("add", { type: "task", title: "talked about" })).items[0];
        await call("comment", { ref: made.id, text: "first words" });
        const shown = await call<ShowResult>("show", { ref: made.id });
        const entry = shown.log.find((change) => change.kind === "commented");
        return { ref: made.id, comment: String(Reflect.get(Object(entry?.payload), "id")) };
    }

    test("the writer edits its own comment; show gives the new text, the journal keeps the old", async () => {
        const { ref, comment } = await commented();
        await call("commentEdit", { ref, comment, text: "better words" });

        const shown = await call<ShowResult>("show", { ref });
        const comments = shown.log.filter((change) => change.kind.startsWith("comment"));
        expect(comments).toHaveLength(1);
        // Before toMatchObject: bun's asymmetric matcher writes itself into the object it checks.
        expect(changeSummary(comments[0])).toMatch(/^ {2}better words {2}\(edited \d{4}-\d\d-\d\d \d\d:\d\d\)$/);
        expect(comments[0].payload).toMatchObject({ id: comment, text: "better words", edited: expect.any(String) });
        const kept = db
            .query<{ payload: string }, []>("SELECT payload FROM changes WHERE kind = 'comment-edited'")
            .get();
        expect(SafeJSON.parse(kept?.payload ?? "null")).toMatchObject({
            text: "better words",
            previous: "first words",
        });
    });

    test("another session may not edit or delete the comment; the owner may delete it", async () => {
        const { ref, comment } = await commented();

        for (const [method, extra] of [
            ["commentEdit", { text: "not mine" }],
            ["commentDelete", {}],
        ] as const) {
            const refused = await callWork(method, { ref, comment, ...extra }, session(other));
            expect(refused).toMatchObject({ ok: false, diagnostics: [{ code: "NOT_YOUR_COMMENT" }] });
        }

        await call("commentDelete", { ref, comment }, owner);
        const shown = await call<ShowResult>("show", { ref });
        const entry = shown.log.find((change) => change.kind === "commented");
        expect(entry?.payload).toEqual({ id: comment, deleted: true });
        expect(entry === undefined ? "" : changeSummary(entry)).toBe(`  comment ${comment} deleted`);
        expect(await callWork("commentEdit", { ref, comment, text: "again" }, session())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "COMMENT_DELETED" }],
        });
    });

    test("the finisher edits its proof: show gives the new text, the journal keeps the old, another session is refused", async () => {
        const made = (await call<{ items: Item[] }>("add", { type: "task", title: "proved" })).items[0];
        await call("finish", { ref: made.id, proof: "bun run test, Mac, abc1234" });

        const refused = await callWork("proofEdit", { ref: made.id, text: "not mine" }, session(other));
        expect(refused).toMatchObject({ ok: false, diagnostics: [{ code: "NOT_YOUR_PROOF" }] });

        await call("proofEdit", { ref: made.id, text: "bun run test, the Mac checkout, **abc1234**" });
        const shown = await call<ShowResult>("show", { ref: made.id });
        // The correction is a row of the history with who, when, and the text before and after (V-09).
        const corrected = shown.log.find((change) => change.kind === "proof-edited");
        expect(corrected?.payload).toMatchObject({
            text: "bun run test, the Mac checkout, **abc1234**",
            previous: "bun run test, Mac, abc1234",
        });
        expect(corrected === undefined ? "" : changeSummary(corrected)).toBe(
            "  corrected the proof: bun run test, the Mac checkout, **abc1234** (was: bun run test, Mac, abc1234)"
        );
        // A row written before the change kept the old text still reads.
        if (corrected !== undefined) {
            const old = { ...corrected, payload: { finish: 1, text: "the new words" } };
            expect(changeSummary(old)).toBe("  corrected the proof: the new words");
        }
        const kept = db.query<{ payload: string }, []>("SELECT payload FROM changes WHERE kind = 'proof-edited'").get();
        expect(SafeJSON.parse(kept?.payload ?? "null")).toMatchObject({
            text: "bun run test, the Mac checkout, **abc1234**",
            previous: "bun run test, Mac, abc1234",
        });
        expect(shown.log.findLast((change) => change.kind === "moved")?.payload).toMatchObject({
            proof: { text: "bun run test, the Mac checkout, **abc1234**", edited: expect.any(String) },
        });

        await call("proofEdit", { ref: made.id, text: "the owner's words" }, owner);
        const again = await call<ShowResult>("show", { ref: made.id });
        expect(again.log.findLast((change) => change.kind === "moved")?.payload).toMatchObject({
            proof: { text: "the owner's words" },
        });
    });

    test("an item nobody finished has no proof to edit", async () => {
        const made = (await call<{ items: Item[] }>("add", { type: "task", title: "unproved" })).items[0];
        expect(await callWork("proofEdit", { ref: made.id, text: "words" }, session())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "NO_PROOF" }],
        });
    });

    test("a comment that names the item's live worker reaches it once, with a receipt; other names are data only", async () => {
        const made = (await call<{ items: Item[] }>("add", { type: "task", title: "held" })).items[0];
        await call("claim", { ref: made.id });
        const sent: string[] = [];
        const telling: WorkSession = {
            ...session(owner),
            ctx: {
                ...ctx(),
                actor: owner,
                ports: {
                    ...ctx().ports,
                    delivery: {
                        async place() {
                            return { label: "pane", live: true };
                        },
                        async deliver(input) {
                            sent.push(input.text);
                            return { outcome: "delivered", to: null, at: "2026-12-09T00:00:00.000Z" };
                        },
                    },
                },
            },
        };

        const told = await callWork(
            "comment",
            { ref: made.id, text: "@session-a use the new endpoint; @bob knows why" },
            telling
        );
        expect(told).toMatchObject({ ok: true, data: { told: { receipt: { outcome: "delivered" } } } });
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain("owner mentioned you on");
        expect(sent[0]).toContain("use the new endpoint");

        await callWork("comment", { ref: made.id, text: "only @bob this time", mentions: ["@Carol"] }, telling);
        expect(sent).toHaveLength(1);

        const shown = await call<ShowResult>("show", { ref: made.id });
        const said = shown.log.filter((change) => change.kind === "commented").map((change) => change.payload);
        expect(said.map((payload) => Reflect.get(Object(payload), "mentions"))).toEqual([
            ["session-a", "bob"],
            ["bob", "carol"],
        ]);
        const deliveries = shown.log.filter((change) => change.kind === "delivered");
        expect(deliveries).toHaveLength(1);
        const quiet = {
            ...deliveries[0],
            payload: {
                key: Reflect.get(Object(deliveries[0].payload), "key"),
                receipt: { outcome: "nobody-alive", to: null, at: "" },
            },
        };
        expect(notifyActionOf(quiet)).toBeNull();
    });

    test("point adds a link with its label, the same pointer again updates it, and unpoint takes it off", async () => {
        const made = (await call<{ items: Item[] }>("add", { type: "task", title: "with links" })).items[0];
        await call("point", { ref: made.id, kind: "url", target: "https://example.com/spec", label: "the spec" });
        await call("point", { ref: made.id, kind: "url", target: "https://example.com/spec", label: "the new spec" });
        const shown = await call<ShowResult>("show", { ref: made.id });
        expect(shown.pointers).toEqual([
            { kind: "url", target: "https://example.com/spec", meta: { label: "the new spec" } },
        ]);
        const added = shown.log.find((change) => change.kind === "pointed");
        expect(added === undefined ? "" : changeSummary(added)).toBe("  url https://example.com/spec");

        await call("unpoint", { ref: made.id, kind: "url", target: "https://example.com/spec" });
        expect((await call<ShowResult>("show", { ref: made.id })).pointers).toEqual([]);
        expect(
            await callWork("unpoint", { ref: made.id, kind: "url", target: "https://example.com/spec" }, session())
        ).toMatchObject({
            ok: false,
            diagnostics: [{ code: "NOT_FOUND" }],
        });
    });

    test("add --template fills the fields the call leaves out, from a built-in or a saved template (M1-15)", async () => {
        const bug = (await call<{ items: Item[] }>("add", { title: "crash on save", template: "bug-report" })).items[0];
        expect(bug.type).toBe("bug");
        expect(bug.body).toContain("Steps:");
        expect(bug.acceptance).toContain("A test covers it");

        await call("uiSet", {
            key: "work.templates",
            value: {
                v: 1,
                templates: [
                    {
                        id: "agent-check",
                        name: "Agent check",
                        type: "check",
                        fields: { title: "Check: ", tags: ["agents"], estimate: "90m", body: "from the template" },
                    },
                ],
            },
        });
        const check = (
            await call<{ items: Item[] }>("add", { title: "login works", template: "agent check", body: "my own text" })
        ).items[0];
        expect(check).toMatchObject({ type: "check", title: "Check: login works", body: "my own text" });
        expect(check.tags).toContain("agents");
        expect(check.fields.estimate).toBe(1.5);

        expect(await callWork("add", { title: "x", template: "nope" }, session())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "NOT_FOUND" }],
        });
        expect(await callWork("add", { title: "x" }, session())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "MISSING_TYPE" }],
        });
    });

    test("watch, watching and show agree per watcher; off stops it", async () => {
        const made = (await call<{ items: Item[] }>("add", { type: "epic", title: "watched" })).items[0];
        expect(await call<unknown>("watch", { ref: made.id })).toEqual({ item: made.id, watching: true });
        expect(await call<unknown>("watching", {})).toEqual({ items: [made.id] });
        expect((await call<ShowResult>("show", { ref: made.id })).watching).toBe(true);
        expect((await call<ShowResult>("show", { ref: made.id }, owner)).watching).toBe(false);
        expect(await call<unknown>("watching", { who: "owner" })).toEqual({ items: [] });

        await call("watch", { ref: made.id, on: false });
        expect(await call<unknown>("watching", {})).toEqual({ items: [] });
    });
});

describe("batch call shape", () => {
    function liveSession(dryRun: boolean): WorkSession {
        return {
            ctx: ctx(),
            call: { dryRun },
            alive: async () => null,
            context: async () => {
                throw new Error("a batch of edits needs no context report");
            },
        };
    }

    test("the help, the README and the verbs agree, and the help is printed with the command", async () => {
        const { Command } = await import("commander");
        const program = new Command();
        registerWorkCommands(program);
        const batch = program.commands.find((command) => command.name() === "batch");
        let printed = "";
        batch?.configureOutput({ writeOut: (text) => (printed += text) });
        batch?.outputHelp();
        const readme = await Bun.file(join(import.meta.dir, "README.md")).text();

        expect(printed).toContain(BATCH_EXAMPLE);
        expect(readme).toContain(BATCH_EXAMPLE);

        for (const verb of batchVerbs()) {
            expect(printed).toContain(verb);
            expect(readme).toContain(`\`${verb}\``);
        }

        expect(batchVerbs()).toEqual(expect.arrayContaining(["spot", "add", "edit", "finish", "addMember"]));
        expect(batchVerbs()).not.toContain("list");
    });

    test("the example call runs as written: a dry run writes nothing, the real run moves the item", async () => {
        const epic = await write(ctx(), { verb: "add", type: "epic", title: "the epic" });
        const task = await write(ctx(), { verb: "add", type: "task", title: "the task" });

        if (!epic.ok || !task.ok) {
            throw new Error("could not make the fixture items");
        }

        const calls: unknown = SafeJSON.parse(
            BATCH_CALLS.replace("w_a", task.data.items[0].id).replace("w_epic", epic.data.items[0].id),
            { strict: true }
        );
        const dry = await callWork("batch", { calls }, liveSession(true));
        expect(dry.ok).toBe(true);
        expect(listItems(db, { under: epic.data.items[0].id })).toMatchObject({ ok: true, rows: [] });

        const real = await callWork("batch", { calls }, liveSession(false));
        expect(real.ok).toBe(true);
        const moved = listItems(db, { under: epic.data.items[0].id });
        expect(moved.ok && moved.rows.map((row) => row.ref)).toEqual([task.data.items[0].id]);
    });

    test("as written, with its placeholder refs, the example stops at the first call", async () => {
        const calls: unknown = SafeJSON.parse(BATCH_CALLS, { strict: true });
        const reply = await callWork("batch", { calls }, liveSession(true));
        expect(reply.ok).toBe(false);
        expect(reply.diagnostics.map((d) => d.code)).toContain("BATCH_STOPPED");
    });

    test("a call that cannot be undone is refused before the first call runs", async () => {
        const calls = [
            { method: "add", params: { title: "first" } },
            { method: "reply", params: { ref: "$1", text: "hello" } },
        ];
        const reply = await callWork("batch", { calls }, liveSession(false));
        expect(reply).toMatchObject({ ok: false, diagnostics: [{ code: "NOT_IN_A_BATCH" }] });
        expect(listItems(db, {})).toMatchObject({ ok: true, rows: [] });
    });

    test('a "$n" ref names the item an earlier call made, so one batch builds three levels', async () => {
        const calls = [
            { method: "add", params: { title: "pasted top", type: "epic" } },
            { method: "add", params: { title: "pasted middle", type: "feature", parent: "$1" } },
            { method: "add", params: { title: "pasted bottom", type: "task", parent: "$2", tags: ["$1"] } },
        ];
        const reply = await callWork("batch", { calls }, liveSession(false));
        expect(reply.ok).toBe(true);

        const rows = listItems(db, { q: "pasted bottom" });
        const bottom = rows.ok ? rows.rows.find((row) => row.title === "pasted bottom") : undefined;
        expect(bottom).toBeDefined();
        const shown = showItem(db, bottom?.ref ?? "");
        expect(shown?.ancestors.map((row) => row.title)).toEqual(["pasted top", "pasted middle"]);
        // Only a ref param is read as a ref: a tag "$1" stays a tag.
        expect(shown?.item.tags).toEqual(["$1"]);
    });

    test('a "$n" ref to a call that made no item stops the batch before that call', async () => {
        const calls = [{ method: "add", params: { title: "orphan", type: "task", parent: "$3" } }];
        const reply = await callWork("batch", { calls }, liveSession(false));
        expect(reply.ok).toBe(false);
        expect(reply.diagnostics.map((d) => d.code)).toEqual(["BATCH_REF"]);
        const rows = listItems(db, { q: "orphan" });
        expect(rows.ok && rows.rows).toEqual([]);
    });

    test("a batch that stops gives back the replies of the calls that ran", async () => {
        const made = { method: "add", params: { title: "made first", type: "task" } };

        for (const last of [
            { method: "add", params: { title: "orphan", type: "task", parent: "$3" } },
            { method: "edit", params: { ref: "w_nowhere0", title: "x" } },
        ]) {
            const reply = await callWork("batch", { calls: [made, last] }, liveSession(false));
            expect(reply.diagnostics[0]?.data).toMatchObject({ completed: [{ ok: true, verb: "add" }] });
        }
    });

    test("a day that the calendar does not have is refused", async () => {
        const call = { method: "add", params: { title: "dated", type: "task", due: "2027-02-30" } };
        const reply = await callWork(call.method, call.params, liveSession(false));
        expect(reply.diagnostics.map((d) => d.code)).toEqual(["INVALID_DATE"]);
    });

    test("a filter over the bound of one query is refused at the door", async () => {
        const reply = await callWork("changes", { kinds: Array(501).fill("created") }, liveSession(false));
        expect(reply.ok).toBe(false);
    });
});

describe("add-member (P5 decision 5)", () => {
    test("an item becomes one more task of an open handoff; a second add changes nothing; a non-handoff target is refused", async () => {
        const posted = postHandoff({ title: "h", tasks: [{ text: "one" }] }, deps);
        const handoff = posted.handoff.id;
        const a = await spot("joins the handoff");
        const reply = await write(ctx(), { verb: "add-member", refs: [a], to: handoff });
        expect(reply.ok).toBe(true);
        expect(getHandoff({ id: handoff }, deps).handoff.tasks.map((t) => t.text)).toEqual([
            "one",
            "joins the handoff",
        ]);
        const members = listItems(db, { under: handoff });
        expect(members.ok && members.rows.map((r) => r.ref)).toContain(a);
        expect(showItem(db, a)?.item.state).toBe("open");

        const again = await write(ctx(), { verb: "add-member", refs: [a], to: handoff });
        expect(again.ok).toBe(true);
        expect(getHandoff({ id: handoff }, deps).handoff.tasks).toHaveLength(2);

        const refused = await write(ctx(), { verb: "add-member", refs: [a], to: a });
        expect(refused.ok ? "" : refused.diagnostics[0].code).toBe("NOT_A_HANDOFF");
        expect(parity()).toEqual([]);
    });

    test("an agent's add to a handoff another session posted is refused before the store writes; the owner's add passes", async () => {
        const posted = postHandoff({ title: "theirs", tasks: [{ text: "one" }] }, env.depsFor(byFor("sess-b", "b")));
        const handoff = posted.handoff.id;
        const a = await spot("the owner moves it in");
        const journal = (): number => (db.query("SELECT COUNT(*) AS n FROM changes").get() as { n: number }).n;
        const before = journal();
        const agent = await write(ctx(), { verb: "add-member", refs: [a], to: handoff });
        expect(agent.ok ? "" : agent.diagnostics.map((d) => d.code).join()).toBe("LEGACY_REFUSED");
        expect(showItem(db, a)?.item.state).toBe("spotted");
        expect(journal()).toBe(before);
        expect(getHandoff({ id: handoff }, deps).handoff.tasks.map((t) => t.text)).toEqual(["one"]);

        const owner = { ...ctx(), actor: ownerAtSurface("TestProj", "hub").actor };
        const b = await spot("the owner moves this one in");
        const reply = await write(owner, { verb: "add-member", refs: [b], to: handoff });
        expect(reply.ok ? "ok" : reply.diagnostics.map((d) => d.message).join()).toBe("ok");
        expect(getHandoff({ id: handoff }, deps).handoff.tasks.map((t) => t.text)).toContain(
            "the owner moves this one in"
        );
    });
});

describe("the tracker connector", () => {
    const item: Item = {
        id: asItemId("w_fixture1"),
        type: "task",
        state: "open",
        project: "App",
        rev: 1,
        title: "x".repeat(510),
        body: "the text",
        tags: [],
        fields: {},
        createdBy: actor,
        createdTs: "2026-11-20T00:00:00.000Z",
        updatedTs: "2026-11-20T00:00:00.000Z",
    };

    test("a title over the limit is cut there, the full title opens the body, and the parent goes by its id", () => {
        const patch = patchOf({ item, pairing: null, labels: [], parentKey: "3540" }, true, {
            mcp: { server: "tracker" },
            project: "app",
        });
        expect(Array.from(String(patch.title))).toHaveLength(500);
        expect(String(patch.title).endsWith("…")).toBe(true);
        expect(patch.body).toBe(`${"x".repeat(510)}\n\nthe text`);
        expect(patch.parentId).toBe(3540);
        expect(
            patchOf({ item, pairing: null, labels: [], parentKey: "3540" }, false, {
                mcp: { server: "t" },
                project: "a",
            })
        ).toEqual({
            status: "todo",
        });
    });

    const settings = { mcp: { server: "t" }, project: "a" };

    test("each local type has an outside type; a lossy one keeps its type in a label, and a pull gives it back", () => {
        expect(outsideType("feature", settings)).toBe("story");
        expect(outsideType("feature", { ...settings, types: { feature: "task" } })).toBe("task");
        expect(typeLabels("feature", settings).add).toEqual(["type:feature"]);
        expect(typeLabels("feature", settings).remove).not.toContain("type:feature");
        expect(typeLabels("bug", settings).add).toEqual([]);
        expect(typeLabels("bug", settings).remove).toContain("type:incident");
        expect(typeLabels("feature", { ...settings, typeLabel: "" })).toEqual({ add: [], remove: [] });
        expect(localTypeOf("qa", ["type:check"], settings)).toBe("check");
        expect(localTypeOf("qa", [], settings)).toBeUndefined();
        expect(localTypeOf("bug", [], settings)).toBe("bug");
        expect(localTypeOf("story", [], settings)).toBe("feature");
        expect(localTypeOf("bug", ["type:feature"], settings)).toBe("bug");
        expect(localTypeOf("journey", [], settings)).toBeUndefined();
    });

    test("an item without a body sends its fields as a marked render, read back as empty until it has a base", () => {
        const { body: _body, ...bare } = item;
        const spotted: Item = {
            ...bare,
            type: "feature",
            title: "short",
            fields: { where: "a.ts:1", why: "it breaks", userSees: "an error" },
        };
        const patch = patchOf({ item: spotted, pairing: null, labels: [] }, true, settings);
        const render = String(patch.body);
        expect(patch.type).toBe("story");
        expect(render.startsWith("**Where:** a.ts:1\n\n**Why:** it breaks\n\n**What a user sees:** an error")).toBe(
            true
        );
        expect(isUntouchedRender(render)).toBe(true);
        expect(isUntouchedRender(render.replace("it breaks", "it breaks badly"))).toBe(false);
        expect(patchOf({ item: { ...spotted, fields: {} }, pairing: null, labels: [] }, true, settings).body).toBe(
            undefined
        );

        const older = String(
            patchOf({ item: { ...spotted, fields: { why: "older" } }, pairing: null, labels: [] }, true, settings).body
        );
        expect(factsOfPatch(patch)).toMatchObject({ title: "short", type: "story", state: "todo", body: render });
        const ours = factsOfPatch(patch);
        const own = { base: {}, ours, ownRender: true };
        expect(outsideFacts({ body: older, status: "todo", parentId: null }, own).body).toBe("");
        expect(outsideFacts({ body: older }, { ...own, ownRender: false }).body).toBe(older);
        expect(outsideFacts({ body: render }, own).body).toBe(render);
        expect(outsideFacts({ body: older }, { ...own, base: { body: older } }).body).toBe(older);
        expect(outsideFacts({ body: "written by hand", parentId: 3540 }, own)).toMatchObject({
            body: "written by hand",
            parent: "3540",
        });
    });

    test("established generated bodies and detached parents are cleared explicitly", () => {
        const pairing = {
            item: item.id,
            connector: "tracker",
            remoteKey: "1",
            born: "local" as const,
            origin: originFor("local"),
            state: "in-sync" as const,
            sent: { body: "previous body" },
            updatedTs: "2026-01-01T00:00:00.000Z",
        };
        const patch = patchOf(
            {
                item: { ...item, body: undefined, title: "short", fields: {} },
                pairing,
                labels: [],
                parentKey: null,
            },
            true,
            settings
        );
        expect(patch).toMatchObject({ body: "", parentId: null });
        expect(factsOfPatch(patch)).toMatchObject({ body: "", parent: "" });
        expect(
            patchOf(
                {
                    item: { ...item, body: undefined, title: "short", fields: {} },
                    pairing: null,
                    labels: [],
                },
                true,
                settings
            ).parentId
        ).toBeUndefined();
    });

    test("a create sends no null parent: a root item leaves parentId out, a child keeps its parent", () => {
        // 2026-12-16: Vitrinka refused 17 root creates at /parentId ("got null, want number or string"), and a retry of
        // the empty remote key took the same path.
        const workspaceSettings = trackerSettings.parse({ server: "tracker", project: "demo", workspace: "team" });
        const root = patchOf({ item, pairing: null, labels: [], parentKey: null }, true, workspaceSettings);
        const args = createArgs(workspaceSettings, root, ["gt:w_1"]);

        expect("parentId" in args).toBe(false);
        expect(args).toMatchObject({ kind: "task", project: "demo", workspace: "team", labels: ["gt:w_1"] });
        expect(factsOfPatch(root).parent).toBe("");
        const child = patchOf({ item, pairing: null, labels: [], parentKey: "3540" }, true, workspaceSettings);
        expect(createArgs(workspaceSettings, child, []).parentId).toBe(3540);
        // A retry: the failed create left the pairing with an empty remote key, so the push takes the create path again.
        const failed = {
            item: item.id,
            connector: "tracker",
            remoteKey: "",
            born: "local" as const,
            origin: originFor("local"),
            state: "failed" as const,
            updatedTs: "2026-12-16T19:44:00.000Z",
        };
        const retry = patchOf({ item, pairing: failed, labels: [], parentKey: null }, true, workspaceSettings);
        expect("parentId" in createArgs(workspaceSettings, retry, [])).toBe(false);
        // NEGATIVE CONTROL: an update still sends null, which clears the parent outside.
        expect(root.parentId).toBeNull();
    });

    test("a parent key that a number cannot hold exactly goes as the string it is", () => {
        const parentOf = (parentKey: string) =>
            patchOf({ item, pairing: null, labels: [], parentKey }, true, settings).parentId;
        expect(parentOf("3540")).toBe(3540);
        expect(parentOf("007")).toBe("007");
        expect(parentOf("9007199254740993")).toBe("9007199254740993");
    });

    test("a rate limit is waited out: Retry-After when named, else a doubling pause up to the cap", () => {
        const limits = { baseMs: 1000, maxMs: 30_000 };
        expect(rateLimitPause('{"code":"rate_limited"} Retry-After: 7', 0, limits)).toBe(7000);
        expect(rateLimitPause("Wait for the Retry-After interval before retrying.", 0, limits)).toBe(1000);
        expect(rateLimitPause("rate_limited", 4000, limits)).toBe(8000);
        expect(rateLimitPause("rate_limited", 20_000, limits)).toBe(30_000);
        expect(rateLimitPause("rate_limited Retry-After: 60", 0, limits)).toBe(60_000);
    });

    test("type round-trip labels participate in the three-way type comparison", () => {
        const mapped = { ...settings, types: { feature: "task", cleanup: "task" } };
        const input = { base: {}, ours: {}, settings: mapped, ownRender: false };
        const ours = trackerFacts({ type: "task", labels: ["type:feature"] }, input);
        const edited = trackerFacts({ type: "task", labels: ["type:cleanup"] }, input);
        expect(ours.type).not.toBe(edited.type);
    });

    test("a backlog task reads back as spotted, the state that goes out as backlog", () => {
        const { body: _body, ...bare } = item;
        const patch = patchOf({ item: { ...bare, state: "spotted" }, pairing: null, labels: [] }, true, settings);
        expect(patch.status).toBe("backlog");
        expect(remoteOf({ id: 3001, status: "backlog" }, "3001", settings).state).toBe("spotted");
        expect(remoteOf({ id: 3002, status: "todo" }, "3002", settings).state).toBe("open");
    });

    test("the connector's check opens the MCP way read-only and as a diagnostic, and a pass opens it to persist", async () => {
        const persisted: (boolean | undefined)[] = [];
        const diagnostic: (boolean | undefined)[] = [];
        const transport = mcpTransportWith(async (fn, options) => {
            persisted.push(options?.persist);
            diagnostic.push(options?.diagnostic);
            const kit = { call: async () => ({ content: [{ type: "text", text: "{}" }] }) };
            return fn(kit as unknown as Parameters<typeof fn>[0]);
        });
        const pass = async () => "done";

        await transport.open({ server: "desk" }, { timeoutMs: 1_000, readOnly: true }, pass);
        await transport.open({ server: "desk" }, { timeoutMs: 1_000 }, pass);
        expect(persisted).toEqual([false, true]);
        // The diagnostic header keeps the gateway from refreshing (and so spending) a stored login during the check.
        expect(diagnostic).toEqual([true, false]);
    });

    test("a rate limit on the last allowed attempt still makes the next call wait out the server's delay", async () => {
        const at: number[] = [];
        const call = pacedCall(
            async () => {
                at.push(Date.now());

                if (at.length === 1) {
                    throw new Error("rate_limited Retry-After: 0.06");
                }

                return { content: [{ type: "text", text: "{}" }] };
            },
            { maxAttempts: 1, deadlineMs: 5_000, baseMs: 1, maxMs: 1 }
        );
        // One attempt only: the refusal goes back at once, but its 60 ms wait is kept.
        await expect(call("tracker", "update", {})).rejects.toThrow("Retry-After: 0.06");
        expect(await call("tracker", "update", {})).toEqual({ content: [{ type: "text", text: "{}" }] });
        expect(at[1] - at[0]).toBeGreaterThanOrEqual(50);
    });

    test("a paced call defers a server delay beyond its operation deadline", async () => {
        let calls = 0;
        const call = pacedCall(
            async () => {
                calls++;
                throw new Error("rate_limited Retry-After: 60");
            },
            { deadlineMs: 10 }
        );
        await expect(call("tracker", "update", {})).rejects.toThrow("rate_limited Retry-After: 60");
        expect(calls).toBe(1);
    });

    test("a paced call after a deferred one waits only what is left of the server's delay", async () => {
        let calls = 0;
        const call = pacedCall(
            async () => {
                calls++;

                if (calls === 1) {
                    throw new Error("rate_limited Retry-After: 0.06");
                }

                return { content: [{ type: "text", text: "{}" }] };
            },
            { deadlineMs: 40, baseMs: 1, maxMs: 1 }
        );
        // 60 ms is past this call's 40 ms deadline, so it goes back at once.
        await expect(call("tracker", "update", {})).rejects.toThrow("Retry-After: 0.06");
        await Bun.sleep(40);
        // About 20 ms of the delay is left, which fits the next call's deadline: it waits and passes.
        expect(await call("tracker", "update", {})).toEqual({ content: [{ type: "text", text: "{}" }] });
        expect(calls).toBe(2);
    });

    test("a Retry-After header reads as seconds, or as the time left until its HTTP date", () => {
        const now = Date.parse("2026-12-17T10:00:00Z");
        expect(retryAfterSeconds("7", now)).toBe(7);
        expect(retryAfterSeconds(" 0.5 ", now)).toBe(0.5);
        expect(retryAfterSeconds("Thu, 17 Dec 2026 10:00:30 GMT", now)).toBe(30);
        expect(retryAfterSeconds("Thu, 17 Dec 2026 09:59:00 GMT", now)).toBe(0);
        expect(retryAfterSeconds("soon", now)).toBeUndefined();
        expect(retryAfterSeconds(undefined, now)).toBeUndefined();
    });

    test("a paced call retries a rate-limited door, answers its result, and stops when the lease is lost", async () => {
        const refusal = new Error('Error POSTing to endpoint: {"code":"rate_limited","error":"rate limit exceeded"}');
        let tries = 0;
        const flaky = async () => {
            tries++;

            if (tries <= 2) {
                throw refusal;
            }

            return { content: [{ type: "text", text: '{"id":1}' }] };
        };
        const call = pacedCall(flaky, { baseMs: 1, maxMs: 4 });
        expect(await call("tracker", "update", {})).toEqual({ content: [{ type: "text", text: '{"id":1}' }] });
        expect(tries).toBe(3);

        let renewals = 0;
        const always = async () => {
            throw refusal;
        };
        const stopped = pacedCall(always, { baseMs: 1, maxMs: 4, keepAlive: () => ++renewals < 2 });
        await expect(stopped("tracker", "update", {})).rejects.toThrow("rate_limited");
        expect(renewals).toBe(2);

        const other = pacedCall(async () => {
            throw new Error("forbidden");
        });
        await expect(other("tracker", "update", {})).rejects.toThrow("forbidden");

        const answered = pacedCall(async () => ({ isError: true, content: [{ type: "text", text: "rate_limited" }] }), {
            baseMs: 1,
            maxMs: 2,
            maxAttempts: 3,
        });
        await expect(answered("tracker", "update", {})).rejects.toThrow("rate_limited");
    });

    test("a paced call sends nothing once the lease is lost, even on its first try", async () => {
        let sent = 0;
        const call = pacedCall(
            async () => {
                sent++;
                return { content: [{ type: "text", text: "{}" }] };
            },
            { keepAlive: () => false }
        );
        await expect(call("tracker", "update", {})).rejects.toThrow("lease was lost");
        expect(sent).toBe(0);
    });

    test("links read back from either side; relates counts both ways, the others only from their own side", () => {
        const links =
            linksOf({
                id: 3528,
                links: [
                    { direction: "out", id: 1, rel: "relates", task: { id: 3540 } },
                    { direction: "in", id: 2, rel: "blocks", task: { id: 3541 } },
                ],
            }) ?? [];
        expect(hasLink(links, { rel: "relates", target: "3540" })).toBe(true);
        expect(hasLink(links, { rel: "blocks", target: "3541" })).toBe(false);
        expect(hasLink(links, { rel: "relates", target: "3541" })).toBe(false);
    });

    test("a pull with the tree reads each task once with its children, level by level, and names each parent by its id", async () => {
        // The door's answer to get {kind: "task", include: ["children"]}: the task's own row, its parentId left out
        // at the top, and its children as compact rows.
        const tasks: Record<string, Record<string, unknown>> = {
            "10": {
                id: 10,
                title: "epic",
                type: "epic",
                status: "todo",
                body: "the plan",
                children: [{ id: 11 }, { id: 12 }],
            },
            "11": {
                id: 11,
                title: "feature",
                type: "story",
                status: "in_progress",
                parentId: 10,
                children: [{ id: 13 }],
            },
            "12": { id: 12, title: "bug", type: "bug", status: "done", parentId: 10, children: [] },
            "13": { id: 13, title: "task", type: "task", status: "todo", parentId: 11, children: [] },
        };
        const calls: Record<string, unknown>[] = [];
        const call = async (_server: string, _tool: string, args?: Record<string, unknown>) => {
            calls.push(args ?? {});
            const task = tasks[String(args?.id)];
            return { content: [{ type: "text", text: SafeJSON.stringify(task) }] };
        };
        const settings = trackerSettings.parse({ server: "tracker", project: "demo" });

        const read = await readTasks(mcpDoor(call, "tracker"), settings, { remoteKeys: ["10"], tree: true });
        expect(read.map(({ remoteKey, parentKey }) => [remoteKey, parentKey])).toEqual([
            ["10", null],
            ["11", "10"],
            ["12", "10"],
            ["13", "11"],
        ]);
        expect(read[0]).toMatchObject({ title: "epic", body: "the plan", state: "open" });
        expect(calls).toEqual(
            ["10", "11", "12", "13"].map((id) => ({ kind: "task", id, include: ["children"], lens: "all" }))
        );

        const looping = async (_server: string, tool: string) => {
            const full = Array.from({ length: 200 }, (_, index) => ({ id: index + 100 }));
            const answer = tool === "list" ? { tasks: full, nextCursor: "again" } : { id: 10, children: full };
            return { content: [{ type: "text", text: SafeJSON.stringify(answer) }] };
        };
        await expect(
            readTasks(mcpDoor(looping, "tracker"), settings, { remoteKeys: ["10"], tree: true })
        ).rejects.toThrow("repeated a page cursor");

        calls.length = 0;
        expect(
            (await readTasks(mcpDoor(call, "tracker"), settings, { remoteKeys: ["13"] })).map(
                ({ remoteKey }) => remoteKey
            )
        ).toEqual(["13"]);
        expect(calls).toEqual([{ kind: "task", id: "13" }]);
    });

    test("pull --tree pages the children of a task whose read lists the full 200 through the list door", async () => {
        const childIds = Array.from({ length: 202 }, (_, index) => 11 + index);
        const calls: { tool: string; args?: Record<string, unknown> }[] = [];
        const call = async (_server: string, tool: string, args?: Record<string, unknown>) => {
            calls.push({ tool, args });

            if (tool === "list") {
                const first = args?.cursor === undefined;
                const page = first ? childIds.slice(0, 200) : childIds.slice(200);
                const body = { tasks: page.map((id) => ({ id })), ...(first ? { nextCursor: "page-2" } : {}) };
                return { content: [{ type: "text", text: SafeJSON.stringify(body) }] };
            }

            const id = Number(args?.id);
            const task =
                id === 10
                    ? {
                          id,
                          title: "epic",
                          status: "todo",
                          children: childIds.slice(0, 200).map((child) => ({ id: child })),
                      }
                    : { id, title: `child ${id}`, status: "todo", parentId: 10, children: [] };
            return { content: [{ type: "text", text: SafeJSON.stringify(task) }] };
        };
        const settings = trackerSettings.parse({ server: "tracker", project: "demo" });

        const read = await readTasks(mcpDoor(call, "tracker"), settings, { remoteKeys: ["10"], tree: true });

        expect(read).toHaveLength(203);
        expect(read.slice(1).map((child) => [child.remoteKey, child.parentKey])).toEqual(
            childIds.map((id) => [String(id), "10"])
        );
        expect(calls.filter(({ tool }) => tool === "list").map(({ args }) => args)).toEqual([
            { kind: "task", project: "demo", parent: 10, lens: "all", limit: 200 },
            { kind: "task", project: "demo", parent: 10, lens: "all", limit: 200, cursor: "page-2" },
        ]);
    });

    test("the settings name the way to the tracker: the old flat server is the MCP way, and the way in use needs its own settings", async () => {
        expect(trackerSettings.parse({ server: "tracker", project: "demo" })).toEqual({
            mcp: { server: "tracker" },
            project: "demo",
        });

        const api = {
            baseUrl: "https://tracker.example",
            token: { type: "secure", path: "work/connectors/tracker/tracker.example" },
        };
        const both = { server: "tracker", api, project: "demo" };
        const ctx = { project: "demo", machinePrefix: "" };
        expect(await trackerConnector.status({ ...ctx, settings: both })).toEqual({
            ok: true,
            detail: "the MCP server tracker, project demo",
        });
        expect(await trackerConnector.status({ ...ctx, settings: { ...both, transport: "api" } })).toEqual({
            ok: true,
            detail: "the API at https://tracker.example, project demo",
        });
        expect(await trackerConnector.status({ ...ctx, settings: { api, project: "demo" } })).toMatchObject({
            detail: "the API at https://tracker.example, project demo",
        });

        // The way in use has no settings, the token is plain text, and no way is named at all.
        expect(trackerSettings.safeParse({ transport: "api", server: "tracker", project: "demo" }).success).toBe(false);
        expect(trackerSettings.safeParse({ api: { ...api, token: "plain" }, project: "demo" }).success).toBe(false);
        expect(trackerSettings.safeParse({ project: "demo" }).success).toBe(false);
    });

    test("a removed parent goes to the tracker as 0, because its update reads a missing parent as leave it", () => {
        const settings = trackerSettings.parse({ server: "tracker", project: "demo", workspace: "team" });
        expect(updateArgs(settings, "41", { status: "todo", parentId: null })).toEqual({
            kind: "task",
            id: "41",
            status: "todo",
            parentId: 0,
            workspace: "team",
        });
        expect(updateArgs(settings, "41", { parentId: 40 })).toMatchObject({ parentId: 40 });
        expect(updateArgs(settings, "41", { title: "t" })).not.toHaveProperty("parentId");
    });

    test("the API door sends each call of the connector as one request, and its answers read as the MCP door's", async () => {
        const seen: {
            route: string;
            query: Record<string, string>;
            body?: unknown;
            auth: string | null;
            ws: string | null;
        }[] = [];
        let limited = 0;
        const answers: Record<string, () => Response> = {
            "GET /api/v1/tasks/10": () =>
                Response.json({
                    id: 10,
                    title: "epic",
                    type: "epic",
                    status: "todo",
                    body: "the plan",
                    children: [{ id: 11 }],
                }),
            "GET /api/v1/tasks/11": () =>
                Response.json({
                    id: 11,
                    title: "feature",
                    type: "story",
                    status: "in_progress",
                    parentId: 10,
                    children: [],
                }),
            "GET /api/v1/tasks/50": () =>
                limited++ === 0
                    ? new Response("rate limit reached", { status: 429, headers: { "Retry-After": "0.01" } })
                    : Response.json({ id: 50, title: "late", status: "todo" }),
            "GET /api/v1/tasks/99": () =>
                Response.json({ error: "no task 99 in workspace team", code: "not_found" }, { status: 404 }),
            "GET /api/v1/projects/demo/tasks": () => Response.json({ tasks: [{ id: 11 }] }),
            "POST /api/v1/tasks": () => Response.json({ id: 12 }, { status: 201 }),
            "PATCH /api/v1/tasks/12": () => Response.json({ id: 12 }),
            "PUT /api/v1/tasks/12/labels": () => Response.json({ labels: [] }),
            "POST /api/v1/tasks/12/links": () => Response.json({ id: 91 }, { status: 201 }),
            "DELETE /api/v1/task-links/90": () => Response.json({ ok: true }),
        };
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(request) {
                const url = new URL(request.url);
                const route = `${request.method} ${url.pathname}`;
                const sent = await request.text();
                seen.push({
                    route,
                    query: Object.fromEntries(url.searchParams),
                    ...(sent !== "" ? { body: SafeJSON.parse(sent, { strict: true }) } : {}),
                    auth: request.headers.get("authorization"),
                    ws: request.headers.get("x-vitrinka-workspace"),
                });
                return answers[route]?.() ?? Response.json({ error: "not found" }, { status: 404 });
            },
        });

        try {
            const client = new VitrinkaApiClient({ baseUrl: `http://127.0.0.1:${server.port}`, token: "test-token" });
            const call = apiDoor(client, { baseMs: 1, maxMs: 4 });
            const settings = trackerSettings.parse({ server: "tracker", project: "demo", workspace: "team" });

            const read = await readTasks(call, settings, { remoteKeys: ["10"], tree: true });
            expect(read.map(({ remoteKey, parentKey }) => [remoteKey, parentKey])).toEqual([
                ["10", null],
                ["11", "10"],
            ]);
            expect(read[0]).toMatchObject({ title: "epic", body: "the plan", state: "open" });

            await call(
                "list",
                { kind: "task", project: "demo", parent: 10, lens: "all", limit: 200, workspace: "team" },
                "list"
            );
            const made = await call(
                "create",
                createArgs(settings, { status: "todo", title: "new", parentId: null }, ["a"]),
                "create"
            );
            expect(made.id).toBe(12);
            await call("update", updateArgs(settings, "12", { title: "renamed", parentId: null }), "update");
            await call("label_task", { id: "12", add: ["x"], remove: ["y"], workspace: "team" }, "label_task");
            const links = new Map([[linkKeyOf({ rel: "blocks", target: "41" }), "90"]]);
            await syncLinks(call, settings, {
                key: "12",
                links: [{ kind: "related", remoteKey: "11" }],
                made: links,
                existing: [{ direction: "out", id: 90, rel: "blocks", target: "41" }],
                complete: true,
            });
            expect([...links]).toEqual([[linkKeyOf({ rel: "relates", target: "11" }), "91"]]);

            expect(
                seen.map(({ route, query, body }) => ({ route, query, ...(body !== undefined ? { body } : {}) }))
            ).toEqual([
                { route: "GET /api/v1/tasks/10", query: { include: "children", lens: "all" } },
                { route: "GET /api/v1/tasks/11", query: { include: "children", lens: "all" } },
                {
                    route: "GET /api/v1/projects/demo/tasks",
                    query: { parent: "10", lens: "all", limit: "200", compact: "1", fields: "summary" },
                },
                {
                    route: "POST /api/v1/tasks",
                    query: {},
                    body: { project: "demo", status: "todo", title: "new", labels: ["a"] },
                },
                { route: "PATCH /api/v1/tasks/12", query: {}, body: { title: "renamed", parentId: 0 } },
                { route: "PUT /api/v1/tasks/12/labels", query: {}, body: { add: ["x"], remove: ["y"] } },
                { route: "POST /api/v1/tasks/12/links", query: {}, body: { toTaskId: 11, rel: "relates" } },
                { route: "DELETE /api/v1/task-links/90", query: {} },
            ]);
            expect(seen.every(({ auth, ws }) => auth === "Bearer test-token" && ws === "team")).toBe(true);

            // A refusal carries the tracker's own answer and never the token; a rate limit waits its Retry-After.
            const refused = await call("get", { kind: "task", id: "99" }, "get 99").catch((error: unknown) =>
                String(error)
            );
            expect(refused).toContain('get 99: {"error":"no task 99 in workspace team","code":"not_found"}');
            expect(refused).not.toContain("test-token");
            expect(await call("get", { kind: "task", id: "50" }, "get 50")).toMatchObject({ id: 50 });
            expect(seen.filter(({ route }) => route === "GET /api/v1/tasks/50")).toHaveLength(2);
            await expect(call("get", { kind: "task", id: "team/7" }, "get")).rejects.toThrow("whole number at id");
            await expect(call("delete", { kind: "task", id: 7 }, "delete")).rejects.toThrow(
                "no request for delete task"
            );
        } finally {
            await server.stop(true);
        }
    });

    test("the API way keeps its token in the vault: connector api saves a pointer, and a pass reads the token through it", async () => {
        const masterKey = randomBytes(32);
        _setMasterKeyProvidersForTest([
            {
                id: "keychain",
                available: async () => true,
                get: async () => masterKey,
                getSync: () => masterKey,
                set: async () => {},
            },
        ]);
        _resetSecretsForTest();
        const sent: (string | null)[] = [];
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            fetch(request) {
                sent.push(request.headers.get("authorization"));
                return Response.json({ tasks: [] });
            },
        });
        const configPath = join(makeTempDir("work-connector-api-"), "config.json");
        const baseUrl = `http://127.0.0.1:${server.port}`;
        const door = { connector: "tracker", project: "App", baseUrl, configPath };
        const codes = async (reply: ReturnType<typeof saveApiDoor>) =>
            (await reply).diagnostics.map(({ code }) => code);

        try {
            expect(await codes(saveApiDoor(door))).toEqual(["NO_TOKEN"]);
            expect(await codes(saveApiDoor({ ...door, connector: "nope", token: "t" }))).toEqual(["NO_CONNECTOR"]);
            expect(await codes(saveApiDoor({ ...door, baseUrl: "ftp://tracker.example", token: "t" }))).toEqual([
                "BAD_ADDRESS",
            ]);
            // A token never goes over plain http to another machine, from the save or from the client.
            expect(await codes(saveApiDoor({ ...door, baseUrl: "http://tracker.example", token: "t" }))).toEqual([
                "BAD_ADDRESS",
            ]);
            expect(() => new VitrinkaApiClient({ baseUrl: "http://tracker.example", token: "t" })).toThrow("https");

            // Each host has a path of its own, and a host on the default port keeps its plain name.
            expect(apiTokenPath("tracker", "https://tracker.example:8443")).toBe(
                "work/connectors/tracker/tracker.example_3a8443"
            );
            expect(apiTokenPath("tracker", "https://tracker.example-8443")).toBe(
                "work/connectors/tracker/tracker.example-8443"
            );
            expect(apiTokenPath("tracker", "https://tracker.example:443")).toBe(
                "work/connectors/tracker/tracker.example"
            );
            expect(apiTokenPath("tracker", "http://[::1]:8080")).toBe("work/connectors/tracker/_5b_3a_3a1_5d_3a8080");

            const secret = `work/connectors/tracker/127.0.0.1_3a${server.port}`;
            expect(await saveApiDoor({ ...door, token: " vault-token\n", use: true })).toMatchObject({
                ok: true,
                data: { secret, tokenSaved: true, inUse: true },
            });
            // The machine file holds the address and a pointer; the token itself is only in the vault.
            const file = await Bun.file(configPath).text();
            expect(file).not.toContain("vault-token");
            const api = { baseUrl, token: { type: "secure", path: secret } };
            expect(SafeJSON.parse(file, { strict: true })).toMatchObject({
                projects: { App: { rules: { connectors: { tracker: { settings: { transport: "api", api } } } } } },
            });
            // A second save without a token keeps the saved one, and the API stays the way in use.
            expect(await saveApiDoor(door)).toMatchObject({ ok: true, data: { tokenSaved: false, inUse: true } });
            // A save the machine file refuses leaves the shared token as it was.
            expect(await codes(saveApiDoor({ ...door, project: "constructor", token: "other-token" }))).toEqual([
                "CONFIG_REFUSED",
            ]);

            const ctx = { settings: { transport: "api", api, project: "demo" }, project: "App", machinePrefix: "" };
            expect(await trackerConnector.reach?.(ctx)).toEqual({
                ok: true,
                detail: `the API at ${baseUrl} answers for the project demo`,
            });
            expect(sent).toEqual(["Bearer vault-token"]);

            const lost = {
                ...ctx,
                settings: {
                    ...ctx.settings,
                    api: { baseUrl, token: { type: "secure", path: "work/connectors/tracker/none" } },
                },
            };
            expect(await trackerConnector.reach?.(lost)).toMatchObject({ ok: false });
            expect(sent).toHaveLength(1);
        } finally {
            await server.stop(true);
            _resetMasterKeyProviders();
            _resetSecretsForTest();
        }
    });

    test("asked keys that sit below one another come back parent first", async () => {
        const call = async (_server: string, _tool: string, args?: Record<string, unknown>) => {
            const id = Number(args?.id);
            const task = { id, title: `task ${id}`, status: "todo", ...(id === 11 ? { parentId: 10 } : {}) };
            return { content: [{ type: "text", text: SafeJSON.stringify(task) }] };
        };
        const settings = trackerSettings.parse({ server: "tracker", project: "demo" });
        const read = await readTasks(mcpDoor(call, "tracker"), settings, { remoteKeys: ["11", "10"] });
        expect(read.map((task) => task.remoteKey)).toEqual(["10", "11"]);
    });

    test("the links follow the item: a missing one is made, a dropped one this side made is deleted, a hand-made one stays", async () => {
        const calls: { tool: string; args?: Record<string, unknown> }[] = [];
        const call = async (_server: string, tool: string, args?: Record<string, unknown>) => {
            calls.push({ tool, args });
            return { content: [{ type: "text", text: '{"id":90}' }] };
        };
        const made = new Map([[linkKeyOf({ rel: "blocks", target: "41" }), "7"]]);
        await syncLinks(mcpDoor(call, "tracker"), trackerSettings.parse({ server: "tracker", project: "demo" }), {
            key: "40",
            links: [{ kind: "related", remoteKey: "42" }],
            made,
            existing:
                linksOf({
                    links: [
                        { direction: "out", id: 7, rel: "blocks", task: { id: 41 } },
                        { direction: "out", id: 8, rel: "duplicates", task: { id: 43 } },
                    ],
                }) ?? [],
            complete: true,
        });
        expect(calls.map(({ tool, args }) => [tool, args?.kind, args?.id])).toEqual([
            ["create", "task_link", 40],
            ["delete", "task_link", 7],
        ]);
        expect([...made]).toEqual([[linkKeyOf({ rel: "relates", target: "42" }), "90"]]);
    });

    test("PR 890 review: a link is deleted only by the id it was made with, never while a target is unpaired", async () => {
        const calls: string[] = [];
        const call = async (_server: string, tool: string) => {
            calls.push(tool);
            return { content: [{ type: "text", text: "{}" }] };
        };
        const settings = trackerSettings.parse({ server: "tracker", project: "demo" });
        const blocks = linkKeyOf({ rel: "blocks", target: "41" });
        // Someone deleted the link this side made (id 7) and made the same relation again by hand (id 9).
        const replaced = new Map([[blocks, "7"]]);
        const existing = [{ direction: "out", id: 9, rel: "blocks", target: "41" }];
        await syncLinks(mcpDoor(call, "tracker"), settings, {
            key: "40",
            links: [],
            made: replaced,
            existing,
            complete: true,
        });
        expect(calls).toEqual([]);
        expect([...replaced]).toEqual([]);

        // A target with no outside key yet is missing from the links, so its link is not dropped.
        const kept = new Map([[blocks, "7"]]);
        const own = [{ direction: "out", id: 7, rel: "blocks", target: "41" }];
        await syncLinks(mcpDoor(call, "tracker"), settings, {
            key: "40",
            links: [],
            made: kept,
            existing: own,
            complete: false,
        });
        expect(calls).toEqual([]);
        expect([...kept]).toEqual([[blocks, "7"]]);

        // A create the tracker answers with no id is not owned, so no later push deletes it.
        const unanswered = new Map<string, string>();
        await syncLinks(mcpDoor(call, "tracker"), settings, {
            key: "40",
            links: [{ kind: "blocks", remoteKey: "41" }],
            made: unanswered,
            existing: [],
            complete: true,
        });
        expect(calls).toEqual(["create"]);
        expect([...unanswered]).toEqual([]);
        expect(linksOf({ id: 40 })).toBeUndefined();
    });
});

describe("unaccept and logged hours (UX round F1)", () => {
    function session(): WorkSession {
        return {
            ctx: ctx(),
            call: {},
            alive: async () => null,
            context: async () => {
                throw new Error("these calls need no context report");
            },
        };
    }

    async function call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        const reply = await callWork(method, params, session());

        if (!reply.ok) {
            throw new Error(reply.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; "));
        }

        return reply.data as T;
    }

    test("unaccept takes an accept back, and refuses once a claim followed it", async () => {
        const id = await spot("accepted by mistake");
        await call("accept", { refs: [id] });
        expect(showItem(db, id)?.item.state).toBe("open");

        await call("unaccept", { refs: [id] });
        expect(showItem(db, id)?.item.state).toBe("spotted");

        await call("accept", { refs: [id] });
        await call("claim", { ref: id });
        await call("release", { ref: id });
        const refused = await callWork("unaccept", { refs: [id] }, session());
        expect(refused.ok).toBe(false);
        expect(refused.diagnostics.map((d) => d.code)).toEqual(["UNACCEPT_REFUSED"]);
        expect(showItem(db, id)?.item.state).toBe("open");
    });

    test("log takes hours, and the outline sums them as spent with the hours left", async () => {
        const epic = (await call<{ items: Item[] }>("add", { type: "epic", title: "hours epic", estimate: 1 }))
            .items[0];
        const task = (
            await call<{ items: Item[] }>("add", { type: "task", title: "hours task", parent: epic.id, estimate: 5 })
        ).items[0];
        await call("log", { ref: task.id, result: "partly", note: "first pass", hours: 2 });
        await call("log", { ref: task.id, result: "partly", hours: 1.5 });
        await call("log", { ref: task.id, result: "failed" });

        const shown = await call<OutlineResult>("outline", { root: epic.id });
        const top = shown.nodes.find((node) => node.ref === epic.id);
        const leaf = shown.nodes.find((node) => node.ref === task.id);
        expect(leaf?.hours).toEqual({ estimate: 5, spent: 3.5, left: 1.5 });
        expect(top?.hours).toEqual({ estimate: 6, spent: 3.5, left: 2.5 });

        const bare = (await call<{ items: Item[] }>("add", { type: "task", title: "no hours", estimate: 2 })).items[0];
        const alone = await call<OutlineResult>("outline", { root: bare.id });
        expect(alone.nodes[0]?.hours).toEqual({ estimate: 2 });
    });
    test("the owner frees an item another session holds: the claim ends and the item is open", async () => {
        const id = (await call<{ items: Item[] }>("add", { type: "task", title: "held by a gone session" })).items[0]
            .id;
        await call("claim", { ref: id });
        expect(showItem(db, id)?.item.state).toBe("active");

        const owner: Actor = { ...actor, kind: "owner", harness: "web", sessionId: null, sessionTitle: null };
        const reply = await callWork("release", { ref: id }, { ...session(), ctx: { ...ctx(), actor: owner } });
        expect(reply.ok).toBe(true);
        expect(showItem(db, id)?.item.state).toBe("open");
        expect(sqlView(db).claims({ item: id, active: true })).toEqual([]);

        // Another session's release of a claim it does not hold stays a no-op.
        await call("claim", { ref: id });
        const other: Actor = { ...actor, sessionId: "sess-other" };
        const claims = () => sqlView(db).claims({ item: id, active: true });
        const held = claims();
        expect(held).toHaveLength(1);
        await callWork("release", { ref: id }, { ...session(), ctx: { ...ctx(), actor: other } });
        expect(showItem(db, id)?.item.state).toBe("active");
        expect(claims()).toEqual(held);
    });
});

describe("the close check on the CLI (waits P5)", () => {
    function session(): WorkSession {
        return {
            ctx: ctx(),
            call: {},
            alive: async () => null,
            context: async () => {
                throw new Error("these calls need no context report");
            },
        };
    }

    function io(over: Partial<FinishIo> = {}): FinishIo & { said: string[]; ran: string[] } {
        const said: string[] = [];
        const ran: string[] = [];
        return {
            stdinTTY: false,
            stdoutTTY: false,
            cwd: "/work/repo",
            closeCheckOf: (ref) => closeCheckFacts(showItem(db, ref)),
            say: (line) => void said.push(line),
            confirm: async () => true,
            askProof: async () => "typed proof",
            runShell: async (command) => {
                ran.push(command);
                return 0;
            },
            ...over,
            said,
            ran,
        };
    }

    async function withCheck(command?: string): Promise<string> {
        const reply = await callWork(
            "add",
            { title: "banner text", type: "task", closeCheck: "the banner shows", closeCheckCommand: command },
            session()
        );
        return reply.ok ? String((reply.data as { items: Item[] }).items[0].id) : "";
    }

    test("the policy runs a stored command only with a command and both ends on a terminal", () => {
        expect(closeCheckRunPolicy({ stdinTTY: true, stdoutTTY: true, hasCommand: true })).toBe("run");
        expect(closeCheckRunPolicy({ stdinTTY: true, stdoutTTY: false, hasCommand: true })).toBe("needs-tty");
        expect(closeCheckRunPolicy({ stdinTTY: false, stdoutTTY: true, hasCommand: true })).toBe("needs-tty");
        expect(closeCheckRunPolicy({ stdinTTY: false, stdoutTTY: false, hasCommand: true })).toBe("needs-tty");
        expect(closeCheckRunPolicy({ stdinTTY: true, stdoutTTY: true, hasCommand: false })).toBe("no-command");
    });

    test("--run-check without a terminal refuses, names the command, runs nothing and writes nothing", async () => {
        const ref = await withCheck("bun test banner");
        const head = journalHead(db);
        const fake = io();
        const prepared = await prepareFinish({ ref, proof: "x" }, true, fake);

        expect("refused" in prepared && prepared.refused.diagnostics[0]).toMatchObject({
            code: "CLOSE_CHECK_NEEDS_TTY",
            data: { command: "bun test banner" },
        });
        expect("refused" in prepared ? prepared.refused.diagnostics[0].message : "").toContain("$ bun test banner");
        expect(fake.ran).toEqual([]);
        expect(journalHead(db)).toBe(head);
        expect(sqlView(db).resolve(ref)?.item.state).toBe("open");

        const bare = await withCheck();
        const none = await prepareFinish({ ref: bare, proof: "x" }, true, io({ stdinTTY: true, stdoutTTY: true }));
        expect("refused" in none && none.refused.diagnostics[0].code).toBe("NO_CLOSE_CHECK_COMMAND");
    });

    test("on a terminal it shows who set the check, asks, runs it, and adds the exit to the proof", async () => {
        const ref = await withCheck("bun test banner");
        const terminal = io({ stdinTTY: true, stdoutTTY: true });
        const prepared = await prepareFinish({ ref, proof: "merged in owner/repo#42" }, true, terminal);

        expect(prepared).toEqual({
            params: { ref, proof: "merged in owner/repo#42. Close check `bun test banner` exited 0 in /work/repo" },
        });
        expect(terminal.ran).toEqual(["bun test banner"]);
        expect(terminal.said[0]).toBe(`How to verify ${ref} can be closed: the banner shows`);
        expect(terminal.said[1]).toBe("  $ bun test banner");
        expect(terminal.said[2]).toStartWith("  set by ");

        const failed = await prepareFinish(
            { ref, proof: "x" },
            true,
            io({ stdinTTY: true, stdoutTTY: true, runShell: async () => 3 })
        );
        expect("refused" in failed && failed.refused.diagnostics[0]).toMatchObject({
            code: "CLOSE_CHECK_FAILED",
            data: { exit: 3 },
        });
        const declined = await prepareFinish(
            { ref, proof: "x" },
            true,
            io({ stdinTTY: true, stdoutTTY: true, confirm: async () => false })
        );
        expect("refused" in declined && declined.refused.diagnostics[0].code).toBe("CLOSE_CHECK_DECLINED");

        const asked = await prepareFinish({ ref }, false, io({ stdinTTY: true, stdoutTTY: true }));
        expect(asked).toEqual({ params: { ref, proof: "typed proof" } });
        expect(await prepareFinish({ ref }, false, io())).toEqual({ params: { ref } });
    });
});

describe("store follow-ups on the CLI (followups round 2026-12-09)", () => {
    async function commandOf(name: string): Promise<{ args: string[]; flags: string[]; aliases: string[] }> {
        const { Command } = await import("commander");
        const program = new Command();
        registerWorkCommands(program);
        const command = program.commands.find((candidate) => candidate.name() === name);

        if (command === undefined) {
            throw new Error(`no command ${name}`);
        }

        return {
            args: command.registeredArguments.map((arg) => arg.name()),
            flags: command.options.map((option) => option.long ?? ""),
            aliases: command.aliases(),
        };
    }

    test("the command that a refusal of an integration prints parses as it stands", async () => {
        const { Command } = await import("commander");
        const program = new Command().exitOverride();
        registerWorkCommands(program);
        const seen: unknown[] = [];
        program.commands
            .find((command) => command.aliases().includes("integration-use"))
            ?.action((integration, options) => void seen.push(integration, options.project));
        const words = workIntegrationUseCommand("meetings", "--project Home").split(" ");
        await program.parseAsync(words.slice(words.indexOf("integration-use")), { from: "user" });
        expect(seen).toEqual(["meetings", "Home"]);
    });

    test("assignee: add, edit, list and outline take --assignee, and edit clears it with --no-assignee", async () => {
        expect((await commandOf("add")).flags).toContain("--assignee");
        expect((await commandOf("edit")).flags).toEqual(expect.arrayContaining(["--assignee", "--no-assignee"]));
        expect((await commandOf("list")).flags).toContain("--assignee");
        expect((await commandOf("outline")).flags).toContain("--assignee");
    });

    test("config set: a machine setting goes through the machineSet writer, any other path as before, with the same reply", async () => {
        const configPath = join(makeTempDir("work-config-set-"), "config.json");
        const codes = async (path: string, raw: string) =>
            (await configSetReply(path, raw, configPath)).diagnostics.map((d) => d.code);

        expect(await configSetReply("machine.reminders.due.hour", "8", configPath)).toMatchObject({
            ok: true,
            data: { path: "machine.reminders.due.hour", file: configPath },
        });
        expect((await configSetReply("machine.triggers.onBattery", '"skip"', configPath)).ok).toBe(true);
        expect((await configSetReply("machine.reminders.wait.afterDays", "14", configPath)).ok).toBe(true);
        expect((await configSetReply("machine.reminders.wait.afterDays", "null", configPath)).ok).toBe(true);
        expect(await codes("machine.reminders.due.hour", "24")).toEqual(["CONFIG_REFUSED"]);
        expect(await codes("machine.triggers.everyMinutes", "4")).toEqual(["CONFIG_REFUSED"]);
        expect(await codes("machine.reminders.due.hour", "eight")).toEqual(["BAD_JSON"]);
        expect(await codes("machine.reminders.due", '{"hour":30}')).toEqual(["CONFIG_REFUSED"]);
        expect((await configSetReply("projects.App.rules.connectors.reminders.enabled", "true", configPath)).ok).toBe(
            true
        );

        const machine = readWorkConfig(configPath).value.machine;
        expect(machine?.reminders?.due?.hour).toBe(8);
        expect(machine?.reminders?.wait?.afterDays).toBeUndefined();
        expect(machine?.triggers?.onBattery).toBe("skip");
        const machineSet = await commandOf("machineSet");
        expect(machineSet.args).toEqual(["path", "value"]);
        expect(machineSet.aliases).toContain("machine-set");
    });

    test("week-accept takes an array or one object of --items, with and without --dry-run", async () => {
        const { Command } = await import("commander");
        const cli = async (...words: string[]) => {
            const program = new Command().exitOverride();
            registerWorkCommands(program);
            const write = process.stdout.write;
            const code = process.exitCode;
            let printed = "";
            process.stdout.write = (chunk: string | Uint8Array) => {
                printed += String(chunk);
                return true;
            };

            try {
                await program.parseAsync([...words, "--json"], { from: "user" });
            } finally {
                process.stdout.write = write;
                process.exitCode = code ?? 0;
            }

            return SafeJSON.parse(printed, { strict: true }) as {
                ok: boolean;
                data?: { items: { id?: string; ref?: string }[] };
                diagnostics?: { code: string }[];
            };
        };
        const added = await cli("add", "Send the offer", "--type", "task");
        const ref = added.data?.items[0]?.id ?? "";
        const row = { ref, start: "2027-01-04", due: "2027-01-05" };
        const dry = async (items: string) => cli("week-accept", "--items", items, "--dry-run");

        for (const items of [SafeJSON.stringify([row]), SafeJSON.stringify(row)]) {
            expect(await dry(items)).toMatchObject({ ok: true, data: { items: [{ ref }] } });
        }

        expect((await dry("[{")).diagnostics?.[0]?.code).toBe("BAD_JSON");
        // Without --dry-run an agent is refused by the role rule, never for its JSON.
        const real = await cli("week-accept", "--items", SafeJSON.stringify([row]));
        expect(real.diagnostics?.map(({ code }) => code) ?? []).not.toContain("BAD_JSON");
        expect(real.ok || real.diagnostics?.[0]?.code === "OWNER_REQUIRED").toBe(true);
    });

    test("snooze: snooze and unsnooze take the ref as an argument, snooze takes --until and --note, list takes --snoozed", async () => {
        const snooze = await commandOf("snooze");
        expect(snooze.args).toEqual(["ref"]);
        expect(snooze.flags).toEqual(expect.arrayContaining(["--until", "--note", "--if-rev", "--dry-run"]));
        expect((await commandOf("unsnooze")).args).toEqual(["ref"]);
        expect((await commandOf("list")).flags).toContain("--snoozed");
        expect((await commandOf("outline")).flags).toContain("--snoozed");
    });

    test("outside blockers: block takes the ref and the target, unblock the ref and the blocker", async () => {
        const block = await commandOf("block");
        expect(block.args).toEqual(["ref", "target"]);
        expect(block.flags).toEqual(expect.arrayContaining(["--kind", "--on", "--arg", "--note", "--if-rev"]));
        expect((await commandOf("unblock")).args).toEqual(["ref", "blocker"]);
    });

    test("sprints: sprint-set takes the name as an argument and --start, --end, --project, --id; sprint-delete the sprint", async () => {
        const set = await commandOf("sprintSet");
        expect(set.aliases).toContain("sprint-set");
        expect(set.args).toEqual(["name"]);
        expect(set.flags).toEqual(expect.arrayContaining(["--start", "--end", "--project", "--id", "--dry-run"]));
        const remove = await commandOf("sprintDelete");
        expect(remove.aliases).toContain("sprint-delete");
        expect(remove.args).toEqual(["sprint"]);
        expect((await commandOf("sprints")).flags).toEqual(
            expect.arrayContaining(["--project", "--projects", "--current"])
        );
    });

    test("triggers-install is the triggersInstall method, so it takes --dry-run and --json like every write", async () => {
        const install = await commandOf("triggersInstall");
        expect(install.aliases).toContain("triggers-install");
        expect(install.args).toEqual([]);
        expect(install.flags).toEqual(expect.arrayContaining(["--json", "--dry-run"]));
    });

    test("triggers-uninstall is the triggersUninstall method, so it takes --dry-run and --json like every write", async () => {
        const uninstall = await commandOf("triggersUninstall");
        expect(uninstall.aliases).toContain("triggers-uninstall");
        expect(uninstall.args).toEqual([]);
        expect(uninstall.flags).toEqual(expect.arrayContaining(["--json", "--dry-run"]));
    });
});

describe("the trigger port's daemon task (w_zm8kipdk)", () => {
    test("install registers work-triggers in the sandbox's daemon config, and its dry run writes nothing", async () => {
        // The test preload points GENESIS_TOOLS_HOME at a temp folder, so the install never reaches the real config.
        expect(genesisToolsDir()).not.toBe(join(homedir(), ".genesis-tools"));
        expect(getConfigPath().startsWith(genesisToolsDir())).toBe(true);
        const port = triggerPort([]);
        const named = await port.install({ dryRun: true });
        expect(named).toMatchObject({ task: TRIGGER_TASK_NAME, every: "every 5 minutes" });
        expect(named.command).toContain(join("work", "triggers", "daemon.ts"));
        expect(await port.scheduled()).toBe(false);

        try {
            expect(await port.install({ dryRun: false })).toEqual(named);
            expect(await port.scheduled()).toBe(true);
            expect(await getTask(TRIGGER_TASK_NAME)).toMatchObject({
                every: "every 5 minutes",
                command: named.command,
                notify: false,
            });
        } finally {
            await unregisterTask(TRIGGER_TASK_NAME);
        }
    });

    test("uninstall removes work-triggers from the sandbox's daemon config, its dry run writes nothing, and a Mac without the task keeps its config", async () => {
        expect(genesisToolsDir()).not.toBe(join(homedir(), ".genesis-tools"));
        const port = triggerPort([]);
        const config = () => Bun.file(getConfigPath()).text();

        try {
            await port.install({ dryRun: false });
            const installed = await config();
            expect(await port.uninstall({ dryRun: true })).toEqual({ task: TRIGGER_TASK_NAME, removed: false });
            expect(await config()).toBe(installed);
            expect(await port.scheduled()).toBe(true);

            expect(await port.uninstall({ dryRun: false })).toEqual({ task: TRIGGER_TASK_NAME, removed: true });
            expect(await port.scheduled()).toBe(false);
            expect(await getTask(TRIGGER_TASK_NAME)).toBeUndefined();

            const removed = await config();
            expect(await port.uninstall({ dryRun: false })).toEqual({ task: TRIGGER_TASK_NAME, removed: false });
            expect(await config()).toBe(removed);
        } finally {
            await unregisterTask(TRIGGER_TASK_NAME);
        }
    });
});
