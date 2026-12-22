import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { callWork, type WorkSession } from "./handlers";
import type { Actor } from "./model/item";
import type { LegacyHandoffs, SessionDelivery } from "./ports";
import { openWorkDb } from "./store/db";
import { journalHead } from "./store/rows";

const actor: Actor = {
    kind: "owner",
    harness: "web",
    sessionId: null,
    sessionTitle: null,
    model: null,
    host: null,
    subagentId: null,
    project: "App",
    repoRoot: null,
    branch: null,
    commitSha: null,
};

const noLegacy: LegacyHandoffs = {
    async write() {
        return { ok: false, error: "no old store in this test" };
    },
    async check(actions) {
        return actions.map(() => ({ ok: true }));
    },
};

const delivery: SessionDelivery = {
    async place() {
        return null;
    },
    async deliver() {
        return { outcome: "unknown", to: null, at: "2026-12-08T10:00:00.000Z" };
    },
};

let db: Database;

function session(): WorkSession {
    return {
        ctx: {
            db,
            actor,
            project: "App",
            ports: { legacy: noLegacy, delivery },
            now: () => "2026-12-08T10:00:00.000Z",
        },
        call: {},
        alive: async () => null,
        context: async () => {
            throw new Error("these calls need no context report");
        },
    };
}

beforeEach(() => {
    db = openWorkDb(":memory:");
});

afterEach(() => {
    db.close();
});

describe("UI state on the server (ADR 0058)", () => {
    test("a set and a get, with no journal entry", async () => {
        const head = journalHead(db);
        const value = { v: 1, global: { density: "compact" }, projects: { App: { density: "roomy" } } };

        expect(await callWork("uiSet", { key: "web.settings", value, ifRev: 0 }, session())).toMatchObject({
            ok: true,
            data: { rev: 1 },
        });
        expect(await callWork("uiGet", { keys: ["web.settings"] }, session())).toMatchObject({
            ok: true,
            data: { values: { "web.settings": { value, rev: 1 } } },
        });
        expect(journalHead(db)).toBe(head);
    });

    test("a stale ifRev is refused with REV_CONFLICT and writes nothing", async () => {
        await callWork("uiSet", { key: "web.views", value: { v: 1, views: [] } }, session());
        expect(
            await callWork("uiSet", { key: "web.views", value: { v: 1, views: [{ id: "a" }] }, ifRev: 1 }, session())
        ).toMatchObject({ ok: true, data: { rev: 2 } });

        const stale = await callWork("uiSet", { key: "web.views", value: { v: 1, views: [] }, ifRev: 1 }, session());
        expect(stale).toMatchObject({ ok: false, diagnostics: [{ code: "REV_CONFLICT", data: { rev: 2 } }] });
        expect(await callWork("uiGet", { keys: ["web.views"] }, session())).toMatchObject({
            data: { values: { "web.views": { value: { views: [{ id: "a" }] }, rev: 2 } } },
        });
    });

    test("an unknown key reads as null, and a key outside a namespace is refused", async () => {
        expect(await callWork("uiGet", { keys: ["web.nothing"] }, session())).toMatchObject({
            ok: true,
            data: { values: { "web.nothing": null } },
        });
        expect(await callWork("uiSet", { key: "settings", value: 1 }, session())).toMatchObject({
            ok: false,
            diagnostics: [{ code: "BAD_KEY" }],
        });
    });

    test("a v0 value (the browser's old shape) is read by the v1 reader", async () => {
        await callWork("uiSet", { key: "web.settings", value: { density: "compact", theme: "gold" } }, session());
        await callWork("uiSet", { key: "web.recents", value: [{ kind: "item", ref: "w_a", ts: "x" }] }, session());

        expect(await callWork("uiGet", { keys: ["web.settings", "web.recents"] }, session())).toMatchObject({
            data: {
                values: {
                    "web.settings": { value: { v: 1, global: { density: "compact", theme: "gold" }, projects: {} } },
                    "web.recents": { value: { v: 1, items: [{ kind: "item", ref: "w_a" }] } },
                },
            },
        });
    });

    test("the recent searches read as { v: 1, items }: a bare list is wrapped, a v1 value comes back as written", async () => {
        const items = [{ q: "type:bug login", ts: "2026-12-15T10:00:00.000Z" }];
        await callWork("uiSet", { key: "web.searches", value: items }, session());
        expect(await callWork("uiGet", { keys: ["web.searches"] }, session())).toMatchObject({
            data: { values: { "web.searches": { value: { v: 1, items }, rev: 1 } } },
        });

        await callWork("uiSet", { key: "web.searches", value: { v: 1, items: [] } }, session());
        expect(await callWork("uiGet", { keys: ["web.searches"] }, session())).toMatchObject({
            data: { values: { "web.searches": { value: { v: 1, items: [] }, rev: 2 } } },
        });
    });

    test("the label looks read as { v: 1, kinds }: a bare kinds map is wrapped, a v1 value comes back as written", async () => {
        const kinds = { type: { bug: { color: "chart-4" } }, project: { "atlas-web": { icon: "letters" } } };
        await callWork("uiSet", { key: "web.labels", value: kinds }, session());
        expect(await callWork("uiGet", { keys: ["web.labels"] }, session())).toMatchObject({
            data: { values: { "web.labels": { value: { v: 1, kinds }, rev: 1 } } },
        });

        const v1 = { v: 1, kinds: { severity: { low: { fill: "solid" } } } };
        await callWork("uiSet", { key: "web.labels", value: v1 }, session());
        expect(await callWork("uiGet", { keys: ["web.labels"] }, session())).toMatchObject({
            data: { values: { "web.labels": { value: v1, rev: 2 } } },
        });
    });
});
