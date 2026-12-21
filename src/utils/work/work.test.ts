import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "@genesiscz/utils/paths";
import { attachmentPath, attachmentsDir, dropAttachment, isStoredAttachment, storeAttachment } from "./attachments";
import { checklistOf } from "./checklist";
import { claimedHandoffTree, handoffClaimantIds, WIDGET_WORK_PREVIEW_CHARS } from "./claimed-handoffs";
import { workFormatters } from "./formatters";
import { mentionsOf } from "./mentions";
import type { ChangeKind } from "./model/change";
import type { Actor } from "./model/item";
import { asItemId } from "./model/item";
import { RANK_CROWDED } from "./model/rank";
import type { ItemState, ItemType } from "./model/vocab";
import type { DeliveryReceipt, LegacyHandoffs, SessionDelivery, SessionPlace } from "./ports";
import { listItems, projectCounts, showItem, triage, workerLabel, workerOf } from "./read";
import { reopen } from "./reopen";
import { projectRuleLoader, setWorkConfigValue } from "./rules/load";
import { type WorkContext, write } from "./service";
import { applyChange } from "./store/apply";
import { openWorkDb } from "./store/db";
import { selectChangesAfter, selectItem } from "./store/rows";
import { WORK_MIGRATIONS } from "./store/schema";
import { SIBLING_ORDER } from "./store/view";
import { parseEstimate, templatesFor } from "./templates";

function actor(sessionId: string | null, extra: Partial<Actor> = {}): Actor {
    return {
        kind: "agent",
        harness: "claude",
        sessionId,
        sessionTitle: sessionId ? `session ${sessionId}` : null,
        model: null,
        host: null,
        subagentId: null,
        project: "Proj",
        repoRoot: null,
        branch: null,
        commitSha: null,
        ...extra,
    };
}

const noLegacy: LegacyHandoffs = {
    async write() {
        return { ok: false, error: "no old store in this test" };
    },
    async check(actions) {
        return actions.map(() => ({ ok: true }));
    },
};

function fakeDelivery(
    outcome: DeliveryReceipt["outcome"] | "dead"
): SessionDelivery & { sent: { key: string; text: string }[] } {
    const sent: { key: string; text: string }[] = [];
    return {
        sent,
        async place(): Promise<SessionPlace | null> {
            return outcome === "dead" ? { label: "gone", live: false } : { label: "cmux pane 1", live: true };
        },
        async deliver(input) {
            sent.push({ key: input.key, text: input.text });
            return {
                outcome: outcome === "dead" ? "nobody-alive" : outcome,
                to: null,
                route: "fake",
                at: "2026-11-17T20:00:00.000Z",
            };
        },
    };
}

let db: Database;
let counter = 0;

function ctx(
    sessionId: string | null,
    delivery: SessionDelivery = fakeDelivery("delivered"),
    extra: Partial<Actor> = {}
): WorkContext {
    return {
        db,
        actor: actor(sessionId, extra),
        project: "Proj",
        ports: { legacy: noLegacy, delivery },
        now: () => `2026-11-17T20:${String(counter++ % 60).padStart(2, "0")}:00.000Z`,
        random: () => `${(counter++).toString(36).padStart(8, "0")}`,
    };
}

beforeEach(() => {
    db = openWorkDb(":memory:");
    counter = 0;
});

afterEach(() => {
    db.close();
});

test("claimed handoffs use active local sessions and keep each member slot and its current state", () => {
    const change = (item: string, kind: ChangeKind, payload: unknown, session = "s-a") =>
        applyChange(db, {
            v: 1,
            item: asItemId(item),
            actor: actor(session, { project: "App" }),
            ts: "2026-11-17T20:00:00.000Z",
            origin: { via: "local" },
            kind,
            payload,
        });
    const create = (id: string, type: ItemType, state: ItemState) =>
        change(id, "created", { title: id, project: "App", type, state, tags: [], fields: {} });
    create("pack", "handoff", "active");
    create("empty", "handoff", "reopened");
    create("ended", "handoff", "done");
    create("dropped", "handoff", "dropped");
    create("released", "handoff", "open");
    create("away", "handoff", "open");
    create("unclaimed", "handoff", "open");
    create("epic", "epic", "open");
    create("ship", "task", "active");
    create("check", "bug", "done");
    for (const id of ["pack", "empty", "ended", "dropped", "released", "epic", "ship"]) {
        change(id, "claimed", {});
    }

    change("pack", "claimed", {}, "s-b");
    change("released", "released", {});
    change("away", "claimed", {}, "s-away");
    change("pack", "linked", { kind: "member", to: "check", slot: "t10" });
    change("pack", "linked", { kind: "member", to: "ship", slot: "t2" });
    change("pack", "linked", { kind: "related", to: "away" });

    expect(handoffClaimantIds(db).sort()).toEqual(["s-a", "s-away", "s-b"]);
    expect(claimedHandoffTree(db, new Set())).toEqual([]);
    const live = new Set(["s-a", "s-b"]);
    const tree = claimedHandoffTree(db, live);
    expect(tree.map((handoff) => handoff.id)).toEqual(["empty", "pack"]);
    expect(tree[0].members).toEqual([]);
    expect(tree[1].project).toBe("App");
    expect(tree[1].claimants.map((claim) => claim.sessionId)).toEqual(["s-a", "s-b"]);
    expect(tree[1].members).toEqual([
        { id: "ship", title: "ship", state: "active", slot: "t2" },
        { id: "check", title: "check", state: "done", slot: "t10" },
    ]);
    const long = "a".repeat(WIDGET_WORK_PREVIEW_CHARS * 2);
    change("ship", "edited", { set: { body: long, acceptance: long } });
    const member = claimedHandoffTree(db, live)[1].members[0];
    expect(member.body).toBe(`${long.slice(0, WIDGET_WORK_PREVIEW_CHARS - 1)}…`);
    expect(member.acceptance).toBe(member.body);

    change("ship", "moved", { from: "active", to: "done" });
    change("pack", "released", {}, "s-a");
    expect(claimedHandoffTree(db, live)[1].members[0].state).toBe("done");
    expect(claimedHandoffTree(db, new Set(["s-a"])).map((handoff) => handoff.id)).toEqual(["empty"]);
});

async function spotted(c: WorkContext, title = "x", extra: Record<string, unknown> = {}): Promise<string> {
    const reply = await write(c, { verb: "spot", title, type: "bug", fields: {}, ...extra });

    if (!reply.ok) {
        throw new Error(reply.diagnostics.map((d) => d.message).join("; "));
    }

    return reply.data.items[0].id;
}

describe("spot", () => {
    test("prints an id and warns once per missing recommended field, with a next action each", async () => {
        const reply = await write(ctx("s1"), { verb: "spot", title: "x", type: "bug", fields: { where: "a.ts:1" } });
        expect(reply.ok).toBe(true);
        const codes = reply.diagnostics.map((d) => `${d.code}:${d.field}`);
        expect(codes).toContain("FIELD_RECOMMENDED:why");
        expect(codes).toContain("FIELD_RECOMMENDED:userSees");
        expect(codes).not.toContain("FIELD_RECOMMENDED:where");
        expect(codes).toContain("CONTEXT_MISSING:during");
        expect(reply.ok && reply.data.items[0].id).toMatch(/^w_[a-z0-9]{8}$/);
        expect(reply.ok && reply.data.items[0].state).toBe("spotted");
        expect(reply.ok && reply.data.items[0].severity).toBeUndefined();
    });

    test("pairs with the caller's one live claim, also from a native subagent of the same session", async () => {
        const lead = ctx("lead-session");
        const handoff = await write(lead, { verb: "add", title: "the handoff", type: "epic" });
        const handoffId = handoff.ok ? handoff.data.items[0].id : "";
        applyChange(db, {
            v: 1,
            ts: "2026-11-17T20:00:00.000Z",
            item: asItemId(handoffId),
            actor: actor("lead-session"),
            kind: "claimed",
            payload: {},
            origin: { via: "local" },
        });

        const sub = ctx("lead-session", fakeDelivery("delivered"), { subagentId: "agent-7" });
        const id = await spotted(sub, "seen by a subagent");
        const listed = listItems(db, { spottedIn: handoffId });
        expect(listed.ok && listed.rows.map((r) => r.ref)).toEqual([id]);
        const shown = showItem(db, id);
        expect(shown?.item.createdBy.subagentId).toBe("agent-7");
    });

    test("pairs a T3 child through the lineage port", async () => {
        const handoff = await write(ctx("parent"), { verb: "add", title: "h", type: "epic" });
        const handoffId = handoff.ok ? handoff.data.items[0].id : "";
        applyChange(db, {
            v: 1,
            ts: "2026-11-17T20:00:00.000Z",
            item: asItemId(handoffId),
            actor: actor("parent"),
            kind: "claimed",
            payload: {},
            origin: { via: "local" },
        });
        const child = ctx("child");
        child.ports.lineage = { leadSessions: async () => ["parent"] };
        const id = await spotted(child);
        expect(showItem(db, id)?.refs.out.find((r) => r.kind === "spotted-in")?.to).toBe(asItemId(handoffId));
    });
});

describe("writes", () => {
    test("a parent is one at most and never a cycle", async () => {
        const c = ctx("s1");
        const a = await spotted(c, "a");
        const b = await spotted(c, "b");
        expect((await write(c, { verb: "edit", ref: b, parent: a })).ok).toBe(true);
        const cycle = await write(c, { verb: "edit", ref: a, parent: b });
        expect(cycle.ok).toBe(false);
        expect(cycle.diagnostics[0].code).toBe("PARENT_CYCLE");
        const d = await spotted(c, "d");
        expect((await write(c, { verb: "edit", ref: b, parent: d })).ok).toBe(true);
        expect(
            showItem(db, b)
                ?.refs.out.filter((r) => r.kind === "parent")
                .map((r) => r.to)
        ).toEqual([asItemId(d)]);
    });

    test("a move places an item between two others; its revision and update time stay", async () => {
        const c = ctx("s1");
        const [a, b, d] = [await spotted(c, "a"), await spotted(c, "b"), await spotted(c, "d")];
        const order = () =>
            db
                .query<{ id: string }, []>(`SELECT id FROM items ORDER BY ${SIBLING_ORDER}`)
                .all()
                .map((row) => row.id);
        const journal = () => db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM changes").get()?.n;
        expect(order()).toEqual([a, b, d]);
        const was = selectItem(db, d);

        expect((await write(c, { verb: "move", ref: d, after: a })).ok).toBe(true);
        expect(order()).toEqual([a, d, b]);
        expect(selectItem(db, d)).toMatchObject({ rev: was?.rev, updatedTs: was?.updatedTs });

        const writes = journal();
        const again = await write(c, { verb: "move", ref: d, after: a, before: b });
        expect(again.ok && again.data.noop).toBe(true);
        expect(journal()).toBe(writes);

        expect((await write(c, { verb: "move", ref: d, before: a })).ok).toBe(true);
        expect(order()).toEqual([d, a, b]);
        const wrong = await write(c, { verb: "move", ref: d, after: b, before: a });
        expect(wrong.ok).toBe(false);
        expect(wrong.diagnostics[0].code).toBe("MOVE_ORDER");
    });

    test("a move next to a row with no rank gives that row the next key at the end", async () => {
        const c = ctx("s1");
        const [a, b, d] = [await spotted(c, "a"), await spotted(c, "b"), await spotted(c, "d")];
        db.run("UPDATE items SET rank = NULL WHERE id = ?", [b]);
        expect((await write(c, { verb: "move", ref: a, after: b })).ok).toBe(true);
        expect(
            db
                .query<{ id: string }, []>(`SELECT id FROM items ORDER BY ${SIBLING_ORDER}`)
                .all()
                .map((row) => row.id)
        ).toEqual([d, b, a]);
    });

    test("a null parent takes an item out, through move and through edit; a null field clears it", async () => {
        const c = ctx("s1");
        const [a, b] = [await spotted(c, "a"), await spotted(c, "b")];
        const parents = () => showItem(db, b)?.refs.out.filter((r) => r.kind === "parent").length;

        expect((await write(c, { verb: "move", ref: b, parent: a })).ok).toBe(true);
        expect(parents()).toBe(1);
        expect((await write(c, { verb: "move", ref: b, parent: null })).ok).toBe(true);
        expect(parents()).toBe(0);
        const none = await write(c, { verb: "move", ref: b, parent: null });
        expect(none.ok && none.data.noop).toBe(true);

        expect((await write(c, { verb: "edit", ref: b, parent: a })).ok).toBe(true);
        expect((await write(c, { verb: "edit", ref: b, parent: null })).ok).toBe(true);
        expect(parents()).toBe(0);

        expect((await write(c, { verb: "edit", ref: b, fields: { due: "2026-12-24", estimate: 3 } })).ok).toBe(true);
        expect((await write(c, { verb: "edit", ref: b, fields: { due: null } })).ok).toBe(true);
        expect(selectItem(db, b)?.fields).toMatchObject({ estimate: 3 });
        expect(selectItem(db, b)?.fields.due).toBeUndefined();
    });

    test("a move refuses a cycle, through a parent and through a handoff that holds the new parent", async () => {
        const c = ctx("s1");
        const [a, b] = [await spotted(c, "a"), await spotted(c, "b")];
        expect((await write(c, { verb: "move", ref: b, parent: a })).ok).toBe(true);
        const cycle = await write(c, { verb: "move", ref: a, parent: b });
        expect(cycle.ok).toBe(false);
        expect(cycle.diagnostics[0].code).toBe("PARENT_CYCLE");

        const stamp = {
            v: 1 as const,
            actor: actor("s1"),
            ts: "2026-11-17T20:00:00.000Z",
            origin: { via: "local" as const },
        };
        applyChange(db, {
            ...stamp,
            item: asItemId("h_cycle"),
            kind: "created",
            payload: { title: "pack", project: "Proj", type: "handoff", state: "open", tags: [], fields: {} },
        });
        applyChange(db, {
            ...stamp,
            item: asItemId("h_cycle"),
            kind: "linked",
            payload: { kind: "member", to: b, slot: "t1" },
        });
        const through = await write(c, { verb: "move", ref: "h_cycle", parent: b });
        expect(through.ok).toBe(false);
        expect(through.diagnostics[0].code).toBe("PARENT_CYCLE");
    });

    test("the journal applied again to an empty store gives the same ranks", async () => {
        const c = ctx("s1");
        const [a, b, d] = [await spotted(c, "a"), await spotted(c, "b"), await spotted(c, "d")];
        expect((await write(c, { verb: "move", ref: d, before: a })).ok).toBe(true);
        expect((await write(c, { verb: "move", ref: a, after: b })).ok).toBe(true);
        const ranks = (from: Database) =>
            from.query<{ id: string; rank: string }, []>("SELECT id, rank FROM items ORDER BY id").all();
        const copy = openWorkDb(":memory:");

        for (const { seq: _seq, ...change } of selectChangesAfter(db, 0, 1000)) {
            applyChange(copy, change);
        }

        expect(ranks(copy)).toEqual(ranks(db));
        copy.close();
    });

    test("600 moves to one spot keep every key short: the store spreads a crowded spot", async () => {
        const c = ctx("s1");
        const ids: string[] = [];

        for (let index = 0; index < 6; index++) {
            ids.push(await spotted(c, `item ${index}`));
        }

        for (let index = 0; index < 600; index++) {
            const moved = index % 2 === 0 ? ids[4] : ids[5];
            const reply = await write(c, { verb: "move", ref: moved, after: ids[1] });
            expect(reply.ok).toBe(true);
        }

        const rows = db
            .query<{ id: string; rank: string }, []>(`SELECT id, rank FROM items ORDER BY ${SIBLING_ORDER}`)
            .all();
        expect(Math.max(...rows.map((row) => row.rank.length))).toBeLessThanOrEqual(RANK_CROWDED);
        expect(rows.map((row) => row.id)).toEqual([ids[0], ids[1], ids[5], ids[4], ids[2], ids[3]]);
    });

    test("accept, finish, a second finish answers a noop, drop needs a reason", async () => {
        const c = ctx("s1");
        const id = await spotted(c);
        expect((await write(c, { verb: "accept", refs: [id], severity: "high" })).ok).toBe(true);
        expect(showItem(db, id)?.item.state).toBe("open");
        const finish = await write(c, {
            verb: "finish",
            ref: id,
            proof: "bun run test, Mac, abc1234",
            commits: ["abc1234"],
        });
        expect(finish.ok && finish.data.items[0].state).toBe("done");
        expect(showItem(db, id)?.pointers).toEqual([{ kind: "commit", target: "abc1234" }]);
        const again = await write(c, { verb: "finish", ref: id, proof: "again" });
        expect(again.ok && again.data.noop).toBe(true);
        const drop = await write(c, { verb: "drop", refs: [id], why: "" });
        expect(drop.ok).toBe(false);
    });

    test("a failed legacy write retains its receipt and retries with the same operation ID", async () => {
        const seen: (string | undefined)[] = [];
        const c = ctx("s1");
        const item = await spotted(c, "handoff item");
        const withLegacy = {
            ...c,
            ports: {
                ...c.ports,
                legacy: {
                    check: async () => [{ ok: true }],
                    write: async (_: unknown, id?: string) => {
                        seen.push(id);
                        return seen.length === 1
                            ? { ok: false, error: "unavailable" }
                            : { ok: true, handoff: "h_example1" };
                    },
                },
            },
        };
        const command = { verb: "handoff", title: "follow-up", from: [item] } as const;
        const call = () => write(withLegacy, { ...command, from: [...command.from] }, { request: "retry" });
        const first = await call();
        expect(first.ok).toBe(false);
        expect(first.receipt?.changes).toHaveLength(1);
        const retry = await call();
        expect(retry).toMatchObject({ ok: true, data: { handoff: "h_example1" }, receipt: { replayed: true } });
        expect(seen[0]).toBeDefined();
        expect(seen).toEqual([seen[0], seen[0]]);
        expect((await call()).receipt?.changes).toEqual(first.receipt?.changes);
        expect(seen).toHaveLength(2);
    });

    test("a request id replays the stored reply and writes nothing more; a dry run writes nothing", async () => {
        const c = ctx("s1");
        const first = await write(c, { verb: "spot", title: "once", type: "idea", fields: {} }, { request: "r1" });
        const second = await write(c, { verb: "spot", title: "once", type: "idea", fields: {} }, { request: "r1" });
        expect(second.receipt?.replayed).toBe(true);
        expect(second.ok ? second.data.items[0].id : "none").toBe(first.ok ? first.data.items[0].id : "first failed");
        const dry = await write(c, { verb: "spot", title: "dry", type: "idea", fields: {} }, { dryRun: true });
        expect(dry.dryRun).toBe(true);
        const all = listItems(db, {});
        expect(all.ok && all.rows.map((r) => r.title)).toEqual(["once"]);
    });

    test("log records an attempt and keeps a measured limit", async () => {
        const c = ctx("s1");
        const id = await spotted(c);
        const reply = await write(c, { verb: "log", ref: id, result: "limit", measured: "42 ranges, 43 target" });
        expect(reply.ok).toBe(true);
        expect(showItem(db, id)?.item.fields.measured).toBe("42 ranges, 43 target");
        expect(showItem(db, id)?.log.some((ch) => ch.kind === "logged")).toBe(true);
    });
});

describe("reopen", () => {
    for (const outcome of ["delivered", "queued", "unknown", "dead"] as const) {
        test(`prints a receipt: ${outcome}`, async () => {
            const delivery = fakeDelivery(outcome);
            const worker = ctx("worker-1", delivery);
            const id = await spotted(worker);
            await write(worker, { verb: "finish", ref: id, proof: "done" });
            const reporter = ctx("reporter", delivery);
            const reply = await reopen(reporter, { ref: id, why: "still broken on the second run" });
            expect(reply.ok).toBe(true);

            if (!reply.ok) {
                return;
            }

            expect(reply.data.item.state).toBe("reopened");
            expect(reply.data.worker?.sessionId).toBe("worker-1");
            expect(reply.data.receipt?.outcome).toBe(outcome === "dead" ? "nobody-alive" : outcome);
            expect(delivery.sent.length).toBe(outcome === "dead" ? 0 : 1);

            if (outcome === "dead") {
                expect(reply.next.length).toBe(3);
            } else {
                expect(delivery.sent[0].key).toMatch(new RegExp(`^work-reopen:${id}:\\d+$`));
            }

            expect(showItem(db, id)?.log.some((ch) => ch.kind === "delivered")).toBe(true);
        });
    }

    test("a repeat with the same request id never sends again", async () => {
        const delivery = fakeDelivery("unknown");
        const worker = ctx("worker-1", delivery);
        const id = await spotted(worker);
        await write(worker, { verb: "finish", ref: id, proof: "done" });
        await reopen(ctx("reporter", delivery), { ref: id, why: "w", request: "rq" });
        const again = await reopen(ctx("reporter", delivery), { ref: id, why: "w", request: "rq" });
        expect(again.receipt?.replayed).toBe(true);
        expect(delivery.sent.length).toBe(1);
    });
});

describe("triage", () => {
    test("groups spotted items and items whose worker is gone, each with next actions", async () => {
        const c = ctx("s1");
        const a = await spotted(c, "seen", { fields: { where: "a.ts:3", why: "w", userSees: "u" } });
        const b = await spotted(c, "worked");
        await write(c, { verb: "finish", ref: b, proof: "p" });
        await reopen(ctx("reporter", fakeDelivery("dead")), { ref: b, why: "no" });
        const rows = await triage(db, "Proj", async () => false);
        const byRef = new Map(rows.map((r) => [r.ref, r]));
        expect(byRef.get(a)?.group).toBe("spotted");
        expect(byRef.get(a)?.where).toBe("a.ts:3");
        expect(byRef.get(a)?.next.map((n) => n.call?.method)).toEqual(["accept", "drop", "addMember", "handoff"]);
        expect(byRef.get(b)?.group).toBe("reopened-no-worker");
    });

    test("an item the owner claimed is never 'worker gone': the owner is a person, not a session (W1-20)", async () => {
        const owner = ctx("owner-web", fakeDelivery("delivered"), { kind: "owner" });
        const id = await spotted(ctx("s1"), "taken on the board");
        await write(owner, { verb: "accept", refs: [id] });
        await write(owner, { verb: "claim", ref: id });
        const rows = await triage(db, "Proj", async () => false);
        expect(rows.find((r) => r.ref === id)).toBeUndefined();
        expect(workerOf(db, asItemId(id))).toMatchObject({ kind: "owner" });
        expect(
            workerLabel({ kind: "owner", harness: "web", sessionId: null, sessionTitle: null, model: null, host: null })
        ).toBe("Owner · web");
    });
});

describe("fixed, waits for the owner (P18)", () => {
    const owner = (delivery: SessionDelivery = fakeDelivery("delivered")) =>
        ctx("owner-1", delivery, { kind: "owner" });

    async function fixedIdea(agent: WorkContext, title: string): Promise<string> {
        const id = await spotted(agent, title, { type: "idea" });
        const reply = await write(agent, { verb: "finish", ref: id, proof: `proof of ${title}` });

        if (!reply.ok || reply.data.items[0].state !== "fixed") {
            throw new Error(`${id} did not wait for the owner`);
        }

        return id;
    }

    function refsOf(result: ReturnType<typeof listItems>): string[] {
        return result.ok ? result.rows.map((row) => row.ref).sort() : [];
    }

    test("the owner confirms two fixed items at once: both are done, keep the agent's proof and worker, and lose the tag", async () => {
        const agent = ctx("finder");
        const first = await fixedIdea(agent, "first");
        const second = await fixedIdea(agent, "second");
        const waiting = await spotted(agent, "still spotted", { type: "idea" });
        expect(refsOf(listItems(db, { states: ["fixed"] }))).toEqual([first, second].sort());
        expect(refsOf(listItems(db, { tag: "awaits-owner" }))).toEqual([first, second].sort());

        const refused = await write(ctx("finder"), { verb: "confirm", refs: [first] });
        expect(refused.ok).toBe(false);
        expect(refused.diagnostics[0].code).toBe("ROLE_REFUSED");
        expect(refused.diagnostics[0].message).toContain(`confirm of ${first} (type idea) needs lead or owner`);

        const confirmed = await write(owner(), { verb: "confirm", refs: [first, second, waiting] });
        expect(confirmed.ok && confirmed.data.items.map((item) => `${item.id} ${item.state}`)).toEqual([
            `${first} done`,
            `${second} done`,
            `${waiting} spotted`,
        ]);
        expect(confirmed.diagnostics.map((d) => d.code)).toEqual(["NOOP"]);
        expect(refsOf(listItems(db, { tag: "awaits-owner" }))).toEqual([]);
        expect(selectItem(db, first)?.tags).toEqual([]);
        expect(workerOf(db, asItemId(first))?.sessionId).toBe("finder");
        expect(
            showItem(db, first)
                ?.log.filter((change) => change.kind === "moved")
                .map((change) => change.payload)
        ).toEqual([
            { from: "spotted", to: "fixed", proof: { text: "proof of first" } },
            { from: "fixed", to: "done" },
        ]);
    });

    test("a rejection reopens a fixed item with the reason and sends it to the agent", async () => {
        const delivery = fakeDelivery("delivered");
        const id = await fixedIdea(ctx("finder", delivery), "half done");
        const reply = await reopen(owner(delivery), { ref: id, why: "the second case still fails" });
        expect(reply.ok).toBe(true);

        if (!reply.ok) {
            return;
        }

        expect(reply.data.item.state).toBe("reopened");
        expect(reply.data.item.tags).toEqual([]);
        expect(reply.data.worker?.sessionId).toBe("finder");
        expect(delivery.sent[0].text).toContain("Why: the second case still fails");
    });

    test("triage shows a fixed item under awaits-owner with confirm and reopen as its next actions", async () => {
        const id = await fixedIdea(ctx("finder"), "waits");
        const rows = await triage(db, "Proj", async () => true);
        const row = rows.find((r) => r.ref === id);
        expect(row).toMatchObject({ group: "awaits-owner", state: "fixed" });
        expect(row?.worker).toBeDefined();
        expect(row?.next.map((n) => n.call?.method)).toEqual(["confirm", "reopen"]);
        const text = workFormatters().triage.text(rows, { tty: false, width: 120 }).join("\n");
        expect(text).toContain("awaits-owner:");
        expect(text).toContain("fixed by:");
    });

    test("a typed awaits-owner tag is left out, and a fixed item keeps the one its state gives", async () => {
        const made = await write(ctx("s1"), { verb: "add", type: "task", title: "tagged" });
        const id = made.ok ? made.data.items[0].id : "";
        const typed = await write(ctx("s1"), { verb: "edit", ref: id, tags: ["x", "awaits-owner"] });
        expect(typed.ok && typed.data.items[0].tags).toEqual(["x"]);
        expect(typed.diagnostics.map((d) => d.code)).toEqual(["TAG_DERIVED"]);

        const fixed = await fixedIdea(ctx("finder"), "tags stay");
        const kept = await write(ctx("finder"), { verb: "edit", ref: fixed, tags: ["y"] });
        expect(kept.ok && kept.data.items[0].tags).toEqual(["y", "awaits-owner"]);
    });

    test("the migration keeps every item and drops a typed awaits-owner tag; a replay of the journal gives the same items", async () => {
        const agent = ctx("finder");
        const confirmed = await fixedIdea(agent, "confirmed");
        const waiting = await fixedIdea(agent, "waiting");
        const rejected = await fixedIdea(agent, "rejected");
        await write(owner(), { verb: "confirm", refs: [confirmed] });
        await reopen(owner(), { ref: rejected, why: "not yet" });
        await write(agent, { verb: "edit", ref: waiting, tags: ["ui"] });
        const plain = await spotted(agent, "plain");

        const items = (target: Database) => target.query("SELECT * FROM items ORDER BY id").all();
        const replayed = openWorkDb(":memory:");

        try {
            for (const change of selectChangesAfter(db, 0, 10_000)) {
                applyChange(replayed, change);
            }

            expect(items(replayed)).toEqual(items(db));
        } finally {
            replayed.close();
        }

        // A row from an older build with a typed copy of the tag keeps only what its state gives.
        db.run("UPDATE items SET tags = ? WHERE id = ?", ['["ui","awaits-owner"]', plain]);
        const before = items(db).length;
        const migration = WORK_MIGRATIONS.find((m) => m.id === "2026-12-work-v4-awaits-owner");
        expect(migration).toBeDefined();
        migration?.apply(db, { tableName: "items" });
        expect(items(db)).toHaveLength(before);
        expect(selectItem(db, plain)?.tags).toEqual(["ui"]);
        expect(selectItem(db, waiting)?.tags).toEqual(["ui", "awaits-owner"]);
        expect(selectItem(db, confirmed)?.state).toBe("done");
    });

    test("the widget counts carry the items that wait for the owner, and a confirm takes them off", async () => {
        const agent = ctx("finder");
        const waiting = await fixedIdea(agent, "waiting");
        await spotted(agent, "still spotted");
        expect(projectCounts(db)).toEqual([{ project: "Proj", spotted: 1, reopened: 0, fixed: 1, held: 0 }]);

        await write(owner(), { verb: "confirm", refs: [waiting] });
        expect(projectCounts(db)).toEqual([{ project: "Proj", spotted: 1, reopened: 0, fixed: 0, held: 0 }]);
    });
});

describe("anchors and project moves", () => {
    test("a move next to one item named on both sides is refused before a row without a rank gets one", async () => {
        const c = ctx("s1");
        const [a, b] = [await spotted(c, "a"), await spotted(c, "b")];
        db.run("UPDATE items SET rank = NULL WHERE id = ?", [b]);
        const reply = await write(c, { verb: "move", ref: a, after: b, before: b });
        expect(reply.diagnostics[0]?.code).toBe("MOVE_ORDER");
        expect(selectItem(db, b)?.rank).toBeUndefined();
    });

    test("a move to another project asks the edit rule of every item below, in the project it is in", async () => {
        const c = ctx("s1");
        const top = await spotted(c, "top");
        const child = await spotted(c, "child", { type: "idea" });
        expect((await write(c, { verb: "move", ref: child, project: "Side" })).ok).toBe(true);
        expect((await write(c, { verb: "move", ref: child, parent: top })).ok).toBe(true);
        const configPath = join(makeTempDir("work-move-rules-"), "config.json");
        const set = await setWorkConfigValue({
            configPath,
            path: "projects.Side.rules.types.idea.writes.edit",
            value: ["owner"],
        });
        expect(set.ok).toBe(true);
        const judged = { ...c, loadRules: projectRuleLoader({ project: "Proj", configPath }) };
        const reply = await write(judged, { verb: "move", ref: top, project: "Other" });
        expect(reply.diagnostics[0]?.code).toBe("ROLE_REFUSED");
        expect([selectItem(db, top)?.project, selectItem(db, child)?.project]).toEqual(["Proj", "Side"]);
    });
});

/** A row made straight in the journal, for the states and shapes a verb does not reach in one step. */
function seed(id: string, type: ItemType, state: ItemState, ts = "2026-11-17T20:00:00.000Z"): void {
    applyChange(db, {
        v: 1,
        item: asItemId(id),
        actor: actor("s1"),
        ts,
        origin: { via: "local" },
        kind: "created",
        payload: { title: id, project: "Proj", type, state, tags: [], fields: {} },
    });
}

function seedLink(from: string, payload: Record<string, unknown>): void {
    applyChange(db, {
        v: 1,
        item: asItemId(from),
        actor: actor("s1"),
        ts: "2026-11-17T20:00:00.000Z",
        origin: { via: "local" },
        kind: "linked",
        payload,
    });
}

describe("limits of a list", () => {
    test("a handoff list is cut and paged in slot order, not in rank order", () => {
        seed("h_slots", "handoff", "open");
        seed("w_late", "task", "open");
        seed("w_early", "task", "open");
        seedLink("h_slots", { kind: "member", to: "w_late", slot: "t2" });
        seedLink("h_slots", { kind: "member", to: "w_early", slot: "t1" });
        const refs = (query: Parameters<typeof listItems>[1]) => {
            const result = listItems(db, query);
            return result.ok ? result.rows.map((row) => row.ref) : [];
        };

        expect(refs({ under: "h_slots", limit: 1 })).toEqual(["w_early"]);
        expect(refs({ under: "h_slots", limit: 1, after: "w_early" })).toEqual(["w_late"]);
    });

    test("triage keeps what waits for the owner when the other states fill their limit", async () => {
        for (let index = 0; index < 2000; index++) {
            seed(`w_s${index}`, "bug", "spotted");
        }

        seed("w_waits", "bug", "fixed", "2026-11-18T20:00:00.000Z");
        const rows = await triage(db, "Proj", async () => false);
        expect(rows.find((row) => row.ref === "w_waits")?.group).toBe("awaits-owner");
    });
});

describe("attachments", () => {
    const bytes = new TextEncoder().encode("a log line");

    test("a name with a run of dots is stored under a name every reader takes", () => {
        const stored = storeAttachment({ item: "w_dots", name: "report..txt", bytes });
        expect(isStoredAttachment(stored.path)).toBe(true);
        expect(attachmentPath("w_dots", stored.file)).toBe(stored.path);
        expect(dropAttachment(stored.path)).toBe(true);
    });

    test("a linked item folder is neither written through, read nor removed from", () => {
        const outside = makeTempDir("work-outside-");
        const file = storeAttachment({ item: "w_seed", name: "a.log", bytes }).file;
        writeFileSync(join(outside, file), bytes);
        symlinkSync(outside, join(attachmentsDir(), "w_linked"));

        expect(attachmentPath("w_linked", file)).toBeNull();
        expect(dropAttachment(join(attachmentsDir(), "w_linked", file))).toBe(false);
        expect(existsSync(join(outside, file))).toBe(true);
        expect(() => storeAttachment({ item: "w_linked", name: "b.log", bytes })).toThrow("attachment store");
    });
});

describe("markdown code", () => {
    const code = [
        "> ```",
        "> - [ ] quoted fence @owner",
        "> ```",
        "",
        "````",
        "```",
        "- [ ] inside a longer fence @owner",
        "````",
        "~~~",
        "~~~ not a closer",
        "- [ ] after a false closer @owner",
        "~~~",
        "",
        "    - [ ] indented code @owner",
    ].join("\n");

    test("no example in code counts as a task or names a person", () => {
        expect(checklistOf(code).total).toBe(0);
        expect(mentionsOf(code)).toEqual([]);
    });

    test("tasks in lists, nested lists and quotes still count", () => {
        const list = ["- [ ] parent", "    - [ ] child", "> - [x] quoted", "1. [ ] numbered"].join("\n");
        expect(checklistOf(list)).toMatchObject({ total: 4, done: 1 });
    });

    test("a nested task under a wide list marker counts", () => {
        expect(checklistOf("-   [ ] a\n      - [ ] b").total).toBe(2);
        expect(checklistOf("1.    [ ] a\n       - [ ] b").total).toBe(2);
        // Five spaces or more after the marker leave the content column one past it, so the text is indented code.
        expect(checklistOf("-      a\n\n      - [ ] b").total).toBe(0);
    });
});

describe("templates", () => {
    test("an estimate too large to round is no estimate", () => {
        expect(parseEstimate(`${"9".repeat(308)}d`)).toBeUndefined();
        expect(parseEstimate(`1${"0".repeat(307)}`)).toBeUndefined();
    });

    test("a project's override of a built-in does not hide it in another project", () => {
        const [builtIn] = templatesFor([], "Other");
        const saved = [{ ...builtIn, name: "Ours", project: "Proj" }];
        expect(templatesFor(saved, "Other").map((one) => one.id)).toContain(builtIn.id);
        expect(templatesFor(saved, "Proj").filter((one) => one.id === builtIn.id)).toHaveLength(1);
    });
});
