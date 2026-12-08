import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { callWork, type WorkSession } from "./handlers";
import type { Actor } from "./model/item";
import { asItemId } from "./model/item";
import type { ItemState } from "./model/vocab";
import type { LegacyHandoffs, SessionDelivery } from "./ports";
import { showItem } from "./read";
import { applyChange } from "./store/apply";
import { openWorkDb } from "./store/db";
import { WORK_MIGRATIONS } from "./store/schema";
import type { TagRow } from "./tags";

const actor: Actor = {
    kind: "owner",
    harness: "claude",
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
let counter = 0;

function session(): WorkSession {
    return {
        ctx: {
            db,
            actor,
            project: "App",
            ports: { legacy: noLegacy, delivery },
            now: () => `2026-12-08T10:${String(counter++ % 60).padStart(2, "0")}:00.000Z`,
            random: () => (counter++).toString(36).padStart(8, "0"),
        },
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

function make(id: string, tags: string[], options: { project?: string; state?: ItemState } = {}): void {
    applyChange(db, {
        v: 1,
        item: asItemId(id),
        actor,
        ts: "2026-12-08T09:00:00.000Z",
        origin: { via: "local" },
        kind: "created",
        payload: {
            title: id,
            project: options.project ?? "App",
            type: "task",
            state: options.state ?? "open",
            tags,
            fields: {},
        },
    });
}

function tagsOf(id: string): string[] {
    return showItem(db, id)?.item.tags ?? [];
}

async function tags(params: Record<string, unknown> = {}): Promise<TagRow[]> {
    return (await call<{ tags: TagRow[] }>("tags", params)).tags;
}

beforeEach(() => {
    db = openWorkDb(":memory:");
    counter = 0;
});

afterEach(() => {
    db.close();
});

describe("the tag registry (ADR 0057)", () => {
    test("the migration fill keeps one unsaved row per tag, spelled as most items spell it", async () => {
        make("w_a", ["perf", "ui"]);
        make("w_b", ["perf", "ui"]);
        make("w_c", ["Perf", "UI"], { state: "done" });
        make("w_d", ["awaits-owner"], { state: "fixed" });
        db.run("DROP TABLE tags");
        WORK_MIGRATIONS.find((migration) => migration.id === "2026-12-work-v5-tags")?.apply(db, { tableName: "work" });

        const stored = db
            .query<{ name: string; saved: number }, []>("SELECT name, saved FROM tags ORDER BY name")
            .all();
        expect(stored).toEqual([
            { name: "perf", saved: 0 },
            { name: "ui", saved: 0 },
        ]);
        // The fill rewrites no item.
        expect(tagsOf("w_c")).toEqual(["Perf", "UI"]);

        const all = await tags({ all: true });
        expect(all.find((row) => row.name === "perf")).toMatchObject({
            usages: 3,
            open: 2,
            variants: ["Perf"],
            projects: ["App"],
        });
    });

    test("no q lists saved tags only; q also finds ad hoc ones; usages count case-insensitively", async () => {
        make("w_a", ["perf", "ci"]);
        make("w_b", ["PERF"], { project: "Api" });
        await call("tagSet", { name: "perf", saved: true, color: "#f80" });

        expect((await tags()).map((row) => row.name)).toEqual(["perf"]);
        expect(await tags()).toMatchObject([{ name: "perf", saved: true, color: "#f80", usages: 2 }]);
        expect((await tags({ q: "c" })).map((row) => row.name)).toEqual(["ci"]);
        expect((await tags({ q: "PE" })).map((row) => [row.name, row.usages])).toEqual([["perf", 2]]);
        expect((await tags({ all: true, project: "Api" })).map((row) => [row.name, row.usages])).toEqual([["perf", 1]]);
    });

    test("a merge rewrites the items in one write, reports the count, and leaves one registry row", async () => {
        make("w_a", ["perfomance"]);
        make("w_b", ["Perfomance", "docs"]);
        make("w_c", ["perf", "perfomance"]);
        await call("tagSet", { name: "perf", saved: true });

        const preview = await callWork(
            "tagRename",
            { from: "perfomance", to: "PERF" },
            {
                ...session(),
                call: { dryRun: true },
            }
        );
        expect(preview).toMatchObject({ ok: true, dryRun: true, data: { items: 3, merged: true } });
        expect(tagsOf("w_a")).toEqual(["perfomance"]);

        expect(await call<{ items: number; merged: boolean }>("tagRename", { from: "perfomance", to: "PERF" })).toEqual(
            { items: 3, merged: true }
        );
        expect(tagsOf("w_a")).toEqual(["perf"]);
        expect(tagsOf("w_b")).toEqual(["perf", "docs"]);
        expect(tagsOf("w_c")).toEqual(["perf"]);
        const edits = db
            .query<{ n: number; stamps: number }, []>(
                "SELECT COUNT(*) AS n, COUNT(DISTINCT ts) AS stamps FROM changes WHERE kind = 'edited'"
            )
            .get();
        // One write: three plain edits with one time stamp.
        expect(edits).toEqual({ n: 3, stamps: 1 });
        expect((await tags({ all: true })).map((row) => [row.name, row.usages, row.saved])).toEqual([
            ["perf", 3, true],
            ["docs", 1, false],
        ]);
    });

    test("a delete removes the tag from every item and the registry; a state's tag is refused", async () => {
        make("w_a", ["old", "keep"]);
        make("w_b", ["OLD"]);
        await call("tagSet", { name: "old", saved: true });

        expect(await call<{ items: number }>("tagDelete", { name: "Old" })).toEqual({ items: 2 });
        expect(tagsOf("w_a")).toEqual(["keep"]);
        expect(tagsOf("w_b")).toEqual([]);
        expect((await tags({ all: true })).map((row) => row.name)).toEqual(["keep"]);

        const refused = await callWork("tagRename", { from: "awaits-owner", to: "waiting" }, session());
        expect(refused).toMatchObject({ ok: false, diagnostics: [{ code: "TAG_DERIVED" }] });
    });

    test("add and edit write the registry's spelling and keep one tag per case-insensitive name", async () => {
        make("w_seed", ["perf"]);
        await call("tagSet", { name: "Customer", saved: true });

        const added = await call<{ items: { id: string; tags: string[] }[] }>("add", {
            title: "new one",
            type: "task",
            tags: ["PERF", "customer", "Perf", "fresh"],
        });
        expect(added.items[0].tags).toEqual(["perf", "Customer", "fresh"]);

        await call("edit", { ref: added.items[0].id, tags: ["CUSTOMER", "Fresh"] });
        expect(tagsOf(added.items[0].id)).toEqual(["Customer", "fresh"]);
    });
});
