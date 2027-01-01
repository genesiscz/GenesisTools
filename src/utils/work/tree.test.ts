import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTempDir } from "@genesiscz/utils/paths";
import { changesFeed } from "./changes";
import { callWork } from "./handlers";
import type { ChangeKind } from "./model/change";
import type { Actor } from "./model/item";
import { asItemId } from "./model/item";
import type { ItemState, ItemType } from "./model/vocab";
import { listItems, showItem, triage } from "./read";
import { forgeOf } from "./repository";
import { applyChange } from "./store/apply";
import { openWorkDb } from "./store/db";
import { createWorkFeed, type WorkChange } from "./store/feed";
import { ancestorsOf, descendantIds, facets, type OutlineNode, type OutlineQuery, outline, rollupOf } from "./tree";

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

let db: Database;
let tick = 0;

function change(item: string, kind: ChangeKind, payload: unknown): void {
    applyChange(db, {
        v: 1,
        item: asItemId(item),
        actor,
        ts: new Date(Date.UTC(2026, 11, 7, 10, 0, tick++)).toISOString(),
        origin: { via: "local" },
        kind,
        payload,
    });
}

interface Make {
    type?: ItemType;
    state?: ItemState;
    project?: string;
    parent?: string;
    tags?: string[];
    title?: string;
    acceptance?: string;
}

function make(id: string, options: Make = {}): void {
    change(id, "created", {
        title: options.title ?? id,
        project: options.project ?? "App",
        type: options.type ?? "task",
        state: options.state ?? "open",
        tags: options.tags ?? [],
        fields: {},
        ...(options.acceptance !== undefined ? { acceptance: options.acceptance } : {}),
    });

    if (options.parent !== undefined) {
        change(id, "linked", { kind: "parent", to: options.parent });
    }
}

function nodes(query: OutlineQuery = {}): OutlineNode[] {
    const result = outline(db, query);

    if ("missing" in result) {
        throw new Error(`missing ${result.missing}`);
    }

    return result.nodes;
}

function refs(query: OutlineQuery = {}): string[] {
    return nodes(query).map((node) => node.ref);
}

function chain(): void {
    make("e", { type: "epic" });
    make("a", { parent: "e" });
    make("b", { parent: "a" });
    make("c", { parent: "b" });
    make("r2");
}

beforeEach(() => {
    db = openWorkDb(":memory:");
    tick = 0;
});

const temporary: string[] = [];

afterEach(() => {
    for (const dir of temporary.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }

    db.close();
});

describe("outline", () => {
    test("a chain of four levels comes back in pre-order, each node with its depth, the node above it and a key", () => {
        chain();
        const out = nodes();
        expect(out.map((node) => [node.ref, node.depth, node.above, node.via])).toEqual([
            ["e", 0, null, "root"],
            ["a", 1, "e", "parent"],
            ["b", 2, "a", "parent"],
            ["c", 3, "b", "parent"],
            ["r2", 0, null, "root"],
        ]);
        expect(out[3].key).toBe("e>a>b>c");
        expect(out[0].children).toBe(1);
        expect(out[0].rollup).toEqual({ total: 3, open: 3, states: { open: 3 } });
    });

    test("a closed node carries when it was closed, an open one does not, and a reopen clears it", () => {
        make("t");
        make("u");
        change("t", "moved", { from: "open", to: "done" });
        const closed = new Date(Date.UTC(2026, 11, 7, 10, 0, 2)).toISOString();
        const byRef = (ref: string) => nodes({ closed: true }).find((node) => node.ref === ref);
        expect(byRef("t")?.closedTs).toBe(closed);
        expect(byRef("u")?.closedTs).toBeUndefined();
        change("t", "moved", { from: "done", to: "reopened" });
        expect(byRef("t")?.closedTs).toBeUndefined();
    });

    test("an epic hangs under an epic, and siblings follow the manual order", () => {
        make("top", { type: "epic" });
        make("sub", { type: "epic", parent: "top" });
        make("x", { parent: "sub" });
        make("y", { parent: "sub" });
        expect(refs()).toEqual(["top", "sub", "x", "y"]);
        change("y", "ranked", { rank: "00000001" });
        expect(refs()).toEqual(["top", "sub", "y", "x"]);
    });

    test("a handoff shows its members in slot order, then its children, and a member is no root", () => {
        make("h", { type: "handoff" });
        make("m10");
        make("m2");
        make("k", { parent: "h" });
        change("h", "linked", { kind: "member", to: "m10", slot: "t10" });
        change("h", "linked", { kind: "member", to: "m2", slot: "t2" });
        expect(nodes().map((node) => [node.ref, node.via, node.slot])).toEqual([
            ["h", "root", undefined],
            ["m2", "member", "t2"],
            ["m10", "member", "t10"],
            ["k", "parent", undefined],
        ]);
    });

    test("a child that is also a member without a slot stays a child, in the manual order", () => {
        make("e", { type: "epic" });
        make("a", { parent: "e" });
        make("b", { parent: "e" });
        change("e", "linked", { kind: "member", to: "b" });
        expect(nodes().map((node) => [node.ref, node.via])).toEqual([
            ["e", "root"],
            ["a", "parent"],
            ["b", "parent"],
        ]);
    });

    test("a filter keeps the path to a match and marks it; closed items show only on request", () => {
        make("e", { type: "epic" });
        make("bug1", { type: "bug", parent: "e", tags: ["ui"] });
        make("t", { parent: "e", title: "payment retries" });
        make("other", { type: "epic" });
        make("t2", { parent: "other" });
        expect(nodes({ types: ["bug"] }).map((node) => [node.ref, node.match])).toEqual([
            ["e", false],
            ["bug1", true],
        ]);
        expect(refs({ tag: "ui" })).toEqual(["e", "bug1"]);
        expect(refs({ q: "retr" })).toEqual(["e", "t"]);
        expect(refs({ q: "ug1" })).toEqual(["e", "bug1"]);

        make("done1", { state: "done", parent: "e" });
        expect(refs()).not.toContain("done1");
        expect(refs({ closed: true })).toContain("done1");
        expect(refs({ states: ["done"] })).toEqual(["e", "done1"]);
        make("gone", { type: "epic", state: "done" });
        make("alive", { parent: "gone" });
        expect(nodes().find((node) => node.ref === "gone")?.match).toBe(false);
    });

    test("depth cuts the levels and the count of children still tells; a limit says that it cut; a root narrows", () => {
        chain();
        const two = nodes({ depth: 2 });
        expect(two.map((node) => node.ref)).toEqual(["e", "a", "r2"]);
        expect(two[1].children).toBe(1);
        expect(outline(db, { limit: 2 })).toMatchObject({ truncated: true, nodes: [{ ref: "e" }, { ref: "a" }] });
        expect(outline(db, {})).toMatchObject({ truncated: false });
        // The depth cut says so too, apart from the row limit; a read that reached the bottom says nothing.
        expect(outline(db, { depth: 2 })).toMatchObject({ truncated: false, deeper: true });
        expect(outline(db, {})).not.toHaveProperty("deeper");
        expect(outline(db, { root: "nope" })).toEqual({ missing: "nope" });
        expect(refs({ root: "a" })).toEqual(["a", "b", "c"]);
    });

    test("a project outline starts where the parent is elsewhere, descends across projects and shows no item as a second top", () => {
        make("A1");
        make("B1", { project: "Other", parent: "A1" });
        make("A2", { parent: "B1" });
        make("B9", { project: "Other" });
        make("A3", { parent: "B9" });
        expect(refs({ project: "App" })).toEqual(["A1", "B1", "A2", "A3"]);
        expect(refs({ project: "Other" })).toEqual(["B1", "A2", "B9", "A3"]);
    });

    test("a top whose parent is elsewhere still takes in what it reaches through another project", () => {
        make("B0", { project: "Other" });
        make("A1", { parent: "B0" });
        make("B1", { project: "Other", parent: "A1" });
        make("A2", { parent: "B1" });
        expect(refs({ project: "App" })).toEqual(["A1", "B1", "A2"]);
    });

    test("a loop through a member reference ends", () => {
        make("h", { type: "handoff" });
        make("t");
        change("h", "linked", { kind: "member", to: "t", slot: "t1" });
        change("h", "linked", { kind: "parent", to: "t" });
        expect(refs({ root: "h" })).toEqual(["h", "t"]);
        expect(descendantIds(db, asItemId("h"))).toEqual([asItemId("t")]);
    });
});

describe("the ids below an id", () => {
    test("a chain of any depth is counted", () => {
        const length = 100_000;
        // Written straight into the tables: a store write per link would take minutes at this length.
        const series = "WITH RECURSIVE series(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM series WHERE n < ? - 1)";
        db.run(
            `${series} INSERT INTO items (id, type, state, project, rev, title, created_by, created_ts, updated_ts)
             SELECT 'n' || n, 'task', 'open', 'App', 1, 'x', '{}', '', '' FROM series`,
            [length]
        );
        db.run(
            `${series} INSERT INTO refs (from_id, kind, to_id, by, ts)
             SELECT 'n' || n, 'parent', 'n' || (n - 1), '{}', '' FROM series WHERE n > 0`,
            [length]
        );

        expect(rollupOf(db, [asItemId("n0")]).get("n0")?.total).toBe(length - 1);
    });

    test("a loop ends, and an item below two parents counts once", () => {
        make("a");
        make("b", { parent: "a" });
        make("c", { parent: "b" });
        make("d", { parent: "a" });
        change("d", "linked", { kind: "member", to: "c", slot: "t1" });
        change("a", "linked", { kind: "parent", to: "c" });
        const counts = rollupOf(db, [asItemId("a"), asItemId("b"), asItemId("c")]);
        expect([...counts].map(([id, rollup]) => [id, rollup.total])).toEqual([
            ["a", 3],
            ["b", 3],
            ["c", 3],
        ]);
    });
});

describe("reads across projects (UX round P3)", () => {
    function across(): void {
        make("e", { type: "epic" });
        make("a", { parent: "e", tags: ["perf"] });
        make("b", { parent: "e", tags: ["Perf", "ui"] });
        make("x", { project: "Api", tags: ["ui"] });
        change("a", "edited", { set: { severity: "high" } });
        change("b", "edited", { set: { severity: "low" } });
        change("x", "edited", { set: { severity: "critical" } });
    }

    test("all: every project under its own node, each root one level down", () => {
        across();
        const out = nodes({ all: true });
        expect(out.map((node) => [node.key, node.type, node.depth])).toEqual([
            ["project:Api", "project", 0],
            ["project:Api>x", "task", 1],
            ["project:App", "project", 0],
            ["project:App>e", "epic", 1],
            ["project:App>e>a", "task", 2],
            ["project:App>e>b", "task", 2],
        ]);
        expect(out[2]).toMatchObject({ ref: "project:App", children: 1, rollup: { total: 3, open: 3 } });
        expect(out[1]).toMatchObject({
            project: "Api",
            createdTs: expect.any(String),
            stateSinceTs: expect.any(String),
        });
        expect(refs({ projects: ["Api"] })).toEqual(["project:Api", "x"]);
    });

    test("array filters: two severities, tags without case, not a tag", () => {
        across();
        expect(refs({ project: "App", severities: ["high", "low"] })).toEqual(["e", "a", "b"]);
        expect(refs({ project: "App", tags: ["PERF"] })).toEqual(["e", "a", "b"]);
        expect(refs({ project: "App", tags: ["perf", "ui"], tagMode: "all" })).toEqual(["e", "b"]);
        expect(refs({ project: "App", notTags: ["ui"] })).toEqual(["e", "a"]);
        const counted = facets(db, {});
        expect("missing" in counted ? null : [counted.projects, counted.tags]).toEqual([
            { App: 3, Api: 1 },
            [
                { tag: "Perf", count: 2 },
                { tag: "ui", count: 2 },
            ],
        ]);
    });

    test("ready and blocked come from open blockers, claims and open children", () => {
        make("blocker");
        make("blocked");
        make("parent");
        make("child", { parent: "parent" });
        make("free");
        change("blocker", "linked", { kind: "blocks", to: "blocked" });
        const byRef = new Map(nodes({ project: "App" }).map((node) => [node.ref, node]));
        expect(byRef.get("blocked")).toMatchObject({ blockedBy: 1, ready: false });
        expect(byRef.get("blocker")).toMatchObject({ blocks: 1, ready: true });
        expect(byRef.get("parent")?.ready).toBe(false);
        expect(byRef.get("free")?.ready).toBe(true);
        expect(refs({ project: "App", blocked: true })).toEqual(["blocked"]);
        expect(refs({ project: "App", ready: true }).sort()).toEqual(["blocker", "child", "free", "parent"]);
    });

    test("a node names its maker and its newest pointer; a node without a pointer has none", () => {
        make("two");
        make("none");
        change("two", "pointed", { pointer: { kind: "file", target: "src/old.ts" } });
        change("two", "pointed", { pointer: { kind: "commit", target: "abc1234" } });
        const byRef = new Map(nodes({ project: "App" }).map((node) => [node.ref, node]));
        expect(byRef.get("two")?.pointer).toEqual({ kind: "commit", target: "abc1234" });
        expect(byRef.get("two")?.maker).toBe("claude s1");
        expect(byRef.get("none")?.pointer).toBeUndefined();
        expect(byRef.get("none")?.maker).toBe("claude s1");
    });

    test("the outline and triage count the ticked acceptance lines; a text without a task list has no count", async () => {
        const acceptance = "- [x] empty state\n- [ ] keyboard\n\n```\n- [ ] in a fence\n```\n1. [X] docs";
        make("listed", { acceptance });
        make("plain", { acceptance: "words only" });
        make("seen", { state: "spotted", acceptance });
        const byRef = new Map(nodes({ project: "App" }).map((node) => [node.ref, node]));
        expect(byRef.get("listed")?.checks).toEqual({ done: 2, total: 3 });
        expect(byRef.get("plain")?.checks).toBeUndefined();
        const rows = await triage(db, "App", async () => null);
        expect(rows.find((row) => row.ref === "seen")?.checks).toEqual({ done: 2, total: 3 });
    });

    test("changes reads the journal since a seq, newest first, with one summary line each", () => {
        make("a");
        const head = changesFeed(db, { limit: 1 }).head;
        change("a", "commented", { text: "looked at it" });
        change("a", "moved", { from: "open", to: "dropped", why: "not needed" });
        const feed = changesFeed(db, { since: head });
        expect(feed.changes.map((row) => [row.kind, row.project, row.summary])).toEqual([
            ["moved", "App", "moved  open → dropped: not needed"],
            ["commented", "App", "commented  looked at it"],
        ]);
        expect(feed.head).toBe(head + 2);
        expect(changesFeed(db, { kinds: ["commented"] }).changes).toHaveLength(1);
    });

    test("changes since a time with another offset reads from that instant, and refuses a text that is no time", () => {
        make("a");
        change("a", "commented", { text: "looked at it" });
        const [last] = changesFeed(db, { limit: 1 }).changes;
        const sameInstant = new Date(Date.parse(last.ts) + 2 * 3_600_000).toISOString().replace("Z", "+02:00");

        expect(changesFeed(db, { since: sameInstant }).changes.map((row) => row.seq)).toContain(last.seq);
        expect(() => changesFeed(db, { since: "yesterday" })).toThrow("neither a sequence number nor a time");
    });

    test("a feed line names its item, the item it points to, and the session that wrote it", () => {
        make("e", { type: "epic", title: "Checkout redesign" });
        make("a", { title: "Fix the login redirect" });
        const head = changesFeed(db, { limit: 1 }).head;
        change("a", "linked", { kind: "parent", to: "e" });
        change("a", "moved", { from: "open", to: "done" });
        const [moved, linked] = changesFeed(db, { since: head }).changes;
        expect(linked).toMatchObject({ title: "Fix the login redirect", toTitle: "Checkout redesign", session: "s1" });
        expect(moved?.title).toBe("Fix the login redirect");
        expect(moved?.toTitle).toBeUndefined();
    });
});

describe("a backlog larger than one query", () => {
    test("triage lists every spotted item, and the tree counts every one", async () => {
        make("seen", { state: "spotted" });
        const columns = db
            .query<{ name: string }, []>("PRAGMA table_info(items)")
            .all()
            .map(({ name }) => name);
        const values = columns.map((name) => (name === "id" ? "id || '_' || n" : name));
        db.run(
            `WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5000)
             INSERT INTO items (${columns.join(", ")}) SELECT ${values.join(", ")} FROM items, c WHERE id = 'seen'`
        );

        expect(await triage(db, "App", async () => null)).toHaveLength(5001);
        const ports = { delivery: { place: async () => null, deliver: () => Promise.reject(new Error("not used")) } };
        const reply = await callWork(
            "tree",
            { project: "App" },
            {
                ctx: { db, actor, project: "App", ports },
                call: {},
                alive: async () => null,
                context: () => Promise.reject(new Error("not used")),
            }
        );
        expect(reply).toMatchObject({ ok: true, data: { spotted: 5001 } });
    });
});

describe("the reads around one item", () => {
    test("the rollup counts every level once, per state", () => {
        make("e", { type: "epic" });
        make("a", { parent: "e", state: "done" });
        make("b", { parent: "e" });
        make("c", { parent: "b", state: "active" });
        make("d", { parent: "b", state: "dropped" });
        expect(rollupOf(db, [asItemId("e"), asItemId("c")])).toEqual(
            new Map([
                ["e", { total: 4, open: 2, states: { done: 1, open: 1, active: 1, dropped: 1 } }],
                ["c", { total: 0, open: 0, states: {} }],
            ])
        );
    });

    test("ancestors come top first, descendants by level, and the facets count a project or a subtree", () => {
        make("e", { type: "epic" });
        make("a", { parent: "e", tags: ["ui", "api"] });
        make("b", { type: "bug", parent: "a", tags: ["ui"] });
        make("z", { project: "Other" });
        expect(ancestorsOf(db, asItemId("b")).map((row) => row.ref)).toEqual(["e", "a"]);
        expect(descendantIds(db, asItemId("e"))).toEqual([asItemId("a"), asItemId("b")]);
        expect(descendantIds(db, asItemId("e"), 1)).toEqual([asItemId("a")]);
        expect(facets(db, { project: "App" })).toMatchObject({
            states: { open: 3 },
            types: { epic: 1, task: 1, bug: 1 },
            tags: [
                { tag: "ui", count: 2 },
                { tag: "api", count: 1 },
            ],
        });
        expect(facets(db, { root: "a" })).toMatchObject({ types: { task: 1, bug: 1 } });
        expect(facets(db, { root: "nope" })).toEqual({ missing: "nope" });
    });

    test("facets count the names comments mention now, and an edit that takes a name out takes it away (W-10)", () => {
        make("a");
        make("b");
        make("c", { project: "Api" });
        change("a", "commented", { id: "k1", text: "@dana look", mentions: ["dana"] });
        change("b", "commented", { id: "k2", text: "@dana and @erin", mentions: ["dana", "erin"] });
        change("c", "commented", { id: "k3", text: "@zoe", mentions: ["zoe"] });
        const said = db
            .query<{ seq: number }, []>("SELECT seq FROM changes WHERE item = 'b' AND kind = 'commented'")
            .get();
        change("b", "comment-edited", { comment: said?.seq, text: "@dana only", mentions: ["dana"] });
        const counted = facets(db, { project: "App" });
        expect("missing" in counted ? null : counted.mentioned).toEqual({ dana: 2 });
        const every = facets(db, {});
        expect("missing" in every ? null : every.mentioned).toEqual({ dana: 2, zoe: 1 });
    });

    test("list reads every level under an item, the tops and a text; show gives the path, the children and the rollup", () => {
        chain();
        const rows = (query: Parameters<typeof listItems>[1]) => {
            const listed = listItems(db, query);
            return listed.ok ? listed.rows.map((row) => row.ref) : [];
        };
        expect(rows({ under: "e" })).toEqual(["a"]);
        expect(rows({ under: "e", deep: true })).toEqual(["a", "b", "c"]);
        expect(rows({ top: true, project: "App" })).toEqual(["e", "r2"]);
        expect(rows({ q: "r2" })).toEqual(["r2"]);

        const shown = showItem(db, "b");
        expect(shown?.ancestors.map((row) => row.ref)).toEqual(["e", "a"]);
        expect(shown?.children.map((row) => row.ref)).toEqual(["c"]);
        expect(shown?.rollup).toEqual({ total: 1, open: 1, states: { open: 1 } });
        expect(showItem(db, "c")?.rollup).toBeUndefined();
    });
});

describe("the repository of an item (UX round F1, w_erbayib4)", () => {
    test("forgeOf names the project page and the commit pages of GitHub and GitLab, and only the page elsewhere", () => {
        expect(forgeOf("git@github.com:acme/app.git")).toEqual({
            web: "https://github.com/acme/app",
            commitBase: "https://github.com/acme/app/commit",
        });
        expect(forgeOf("https://gitlab.com/acme/group/app.git").commitBase).toBe(
            "https://gitlab.com/acme/group/app/-/commit"
        );
        expect(forgeOf("/srv/git/app.git")).toEqual({});
    });

    test("show names the repo root of the item's newest change, else of its project, with the forge's pages", () => {
        const root = mkdtempSync(join(tmpdir(), "work-repo-"));
        temporary.push(root);
        mkdirSync(join(root, ".git"));
        writeFileSync(join(root, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:acme/app.git\n');
        writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
        make("w_repo_a");
        make("w_repo_b");
        expect(showItem(db, "w_repo_a")?.repository).toBeUndefined();

        applyChange(db, {
            v: 1,
            item: asItemId("w_repo_a"),
            actor: { ...actor, repoRoot: root },
            ts: new Date(Date.UTC(2026, 11, 7, 11, 0, tick++)).toISOString(),
            origin: { via: "local" },
            kind: "commented",
            payload: { text: "worked here" },
        });

        const expected = {
            root,
            remote: "git@github.com:acme/app.git",
            commitBase: "https://github.com/acme/app/commit",
        };
        expect(showItem(db, "w_repo_a")?.repository).toMatchObject(expected);
        expect(showItem(db, "w_repo_b")?.repository).toMatchObject(expected);
    });
});

describe("ready and the journal readers", () => {
    test("an open grandchild under a closed child keeps the item from being ready", () => {
        make("top");
        make("mid", { parent: "top", state: "done" });
        make("leaf", { parent: "mid" });
        expect(nodes().find((node) => node.ref === "top")?.ready).toBe(false);
        const listed = listItems(db, { ready: true });
        expect(listed.ok && listed.rows.map((row) => row.ref)).toEqual(["leaf"]);
    });

    test("without follow a since read gives the newest matches and the journal's head, as the pages read it", () => {
        for (let index = 0; index < 1200; index++) {
            make(`n${index}`);
        }

        const head = changesFeed(db, { limit: 1 }).head;
        const newest = changesFeed(db, { since: 0, limit: 200 });
        expect(newest.changes[0]?.seq).toBe(head);
        expect(newest.head).toBe(head);
        const older = changesFeed(db, { since: 0, limit: 200, before: newest.changes.at(-1)?.seq });
        expect(older.changes).toHaveLength(200);
        const following = changesFeed(db, { since: 0, limit: 200, follow: true });
        expect(following.changes.at(-1)?.seq).toBeLessThan(older.changes.at(-1)?.seq ?? 0);
        expect(following.head).toBe(following.changes[0]?.seq);
    });

    test("a followed since read cut at its limit gives the oldest matches, and its head reads the rest", () => {
        make("one");
        const since = changesFeed(db).head;
        make("two");
        make("three");
        make("four");
        const first = changesFeed(db, { since, limit: 2, follow: true });
        expect(first.changes.map((change) => change.item)).toEqual(["three", "two"]);
        const rest = changesFeed(db, { since: first.head, limit: 2, follow: true });
        expect(rest.changes.map((change) => change.item)).toEqual(["four"]);
        expect(rest.head).toBe(changesFeed(db).head);
    });

    test("the live feed reports a backlog in batches, each with the seq of its last row", () => {
        const path = join(makeTempDir("work-feed-"), "work.db");
        const feed = createWorkFeed({ path, batchRows: 2 });
        const seen: WorkChange[] = [];
        feed.head();
        const unsubscribe = feed.subscribe((change) => seen.push(change));
        const memory = db;
        db = openWorkDb(path);

        try {
            make("one");
            make("two");
            make("three");
        } finally {
            db.close();
            db = memory;
        }

        feed.check();
        feed.check();
        unsubscribe();
        expect(seen.map((change) => [change.seq, change.items])).toEqual([
            [2, ["one", "two"]],
            [3, ["three"]],
        ]);
    });

    test("the live feed names the parent of a link too, so its open detail is read again", () => {
        const path = join(makeTempDir("work-feed-"), "work.db");
        const feed = createWorkFeed({ path });
        const seen: WorkChange[] = [];
        feed.head();
        const unsubscribe = feed.subscribe((change) => seen.push(change));
        const source = openWorkDb(path);

        try {
            source
                .query(
                    "INSERT INTO changes (v, ts, item, actor, kind, payload, origin) VALUES (1, ?, 'child', 'owner', 'linked', ?, 'cli')"
                )
                .run("2026-12-01T10:00:00.000Z", '{"kind":"parent","to":"parent"}');
        } finally {
            source.close();
        }

        feed.check();
        unsubscribe();
        expect(seen.map((change) => change.items)).toEqual([["child", "parent"]]);
    });
});
