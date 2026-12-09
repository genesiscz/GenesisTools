import { describe, expect, test } from "bun:test";
import {
    type ChangeRow,
    changeActorLabel,
    changeBucket,
    digestOf,
    parseSeen,
} from "@app/work/ui/features/activity/activity-model";
import type { OutlineNode, OutlineResult } from "@genesiscz/utils/work/tree";
import { attentionLines, myWork, projectStats, sortProjectStats, workerCards, workerLastSeen } from "./needs-model";
import {
    acceptableRefs,
    acceptTitle,
    activeByProject,
    confirmableRefs,
    duplicateRefs,
    epicLines,
    itemLines,
    pairingIssues,
    spotterLabel,
    type TriageRow,
    triageCounts,
    triageSections,
    withoutTaken,
} from "./overview-model";
import { moveProject, orderProjects, projectCounts, titleCount } from "./sidebar-projects";
import { workerAnchor } from "./WorkerLink";

function triageRow(ref: string, group: TriageRow["group"], extra: Partial<TriageRow> = {}): TriageRow {
    return {
        ref,
        group,
        type: "bug",
        state: "spotted",
        title: `Title ${ref}`,
        createdTs: "2026-12-01T10:00:00.000Z",
        next: [],
        ...extra,
    };
}

function node(ref: string, above: string | null, extra: Partial<OutlineNode> = {}): OutlineNode {
    return {
        ref,
        state: "open",
        type: "epic",
        title: `Epic ${ref}`,
        project: "demo",
        key: ref,
        above,
        via: above === null ? "root" : "parent",
        depth: 0,
        children: 0,
        rollup: { total: 10, open: 4, states: { open: 4, done: 6 } },
        match: true,
        tags: [],
        updatedTs: "2026-12-01T10:00:00.000Z",
        createdTs: "2026-12-01T10:00:00.000Z",
        stateSinceTs: "2026-12-01T10:00:00.000Z",
        blockedBy: 0,
        blocks: 0,
        ready: false,
        ...extra,
    };
}

describe("triage", () => {
    const rows = [
        triageRow("w_a", "active-worker-gone", { state: "active" }),
        triageRow("w_b", "spotted"),
        triageRow("w_c", "spotted-in-finished"),
        triageRow("w_d", "spotted"),
    ];

    test("counts every group, also the empty ones", () => {
        expect(triageCounts(rows)).toEqual({
            "awaits-owner": 0,
            spotted: 2,
            "spotted-in-finished": 1,
            "reopened-no-worker": 0,
            "active-worker-gone": 1,
        });
    });

    test("sections keep the group order and leave out an empty group", () => {
        expect(triageSections(rows).map((section) => [section.group, section.rows.map((row) => row.ref)])).toEqual([
            ["spotted", ["w_b", "w_d"]],
            ["spotted-in-finished", ["w_c"]],
            ["active-worker-gone", ["w_a"]],
        ]);
    });

    test("accept takes only the selected spotted rows", () => {
        expect(acceptableRefs(rows, new Set(["w_a", "w_c", "w_d"]))).toEqual(["w_c", "w_d"]);
    });

    test("confirm takes only the selected rows that wait for the owner, and their group comes first", () => {
        const waiting = [...rows, triageRow("w_e", "awaits-owner", { state: "fixed" })];
        expect(confirmableRefs(waiting, new Set(["w_a", "w_e"]))).toEqual(["w_e"]);
        expect(triageSections(waiting)[0]?.group).toBe("awaits-owner");
    });
});

describe("epicLines", () => {
    test("keeps the matched epics and indents them by the epics above", () => {
        const outline: OutlineResult = {
            truncated: false,
            nodes: [
                node("w_root", null, { type: "feature", match: false }),
                node("w_top", "w_root", { depth: 1 }),
                node("w_child", "w_top", { depth: 2, rollup: { total: 3, open: 0, states: { done: 3 } } }),
                node("w_task", "w_top", { depth: 2, type: "task", match: false }),
            ],
        };

        expect(epicLines(outline)).toEqual([
            { ref: "w_top", title: "Epic w_top", depth: 0, open: 4, total: 10, closed: 6 },
            { ref: "w_child", title: "Epic w_child", depth: 1, open: 0, total: 3, closed: 3 },
        ]);
    });
});

describe("pairingIssues", () => {
    test("lists failed before drift, once per item and pairing, and skips the ones in sync", () => {
        const drift = { connector: "tracker", enabled: true, remoteKey: "41", state: "drift", note: "changed here" };
        const rows = [
            { ref: "w_m", state: "open", type: "task", title: "Member", project: "demo", pairings: [drift] },
            {
                ref: "w_e",
                state: "open",
                type: "epic",
                title: "Epic",
                project: "demo",
                pairings: [{ connector: "tracker", enabled: true, remoteKey: "40", state: "in-sync" }],
            },
            {
                ref: "w_s",
                state: "spotted",
                type: "bug",
                title: "Title w_s",
                project: "other",
                pairings: [
                    { connector: "tracker", displayName: "Tracker", enabled: true, remoteKey: "42", state: "failed" },
                ],
            },
            { ref: "w_m", state: "open", type: "task", title: "Member", project: "demo", pairings: [drift] },
            { ref: "w_plain", state: "open", type: "task", title: "No pairings", project: "demo" },
        ];

        expect(pairingIssues(rows)).toEqual([
            {
                ref: "w_s",
                title: "Title w_s",
                project: "other",
                connector: "Tracker",
                remoteKey: "42",
                state: "failed",
            },
            {
                ref: "w_m",
                title: "Member",
                project: "demo",
                connector: "tracker",
                remoteKey: "41",
                state: "drift",
                note: "changed here",
            },
        ]);
        expect(pairingIssues(undefined)).toEqual([]);
    });
});

describe("activity", () => {
    test("keeps the active rows of each project, newest first, and skips a row without the asked columns", () => {
        const lines = itemLines([
            { ref: "w_1", project: "a", state: "done", type: "task", title: "One", updated: "2026-12-01T10:00:00Z" },
            {
                ref: "w_2",
                project: "a",
                state: "active",
                type: "task",
                title: "Two",
                worker: "claude 1234abcd",
                updated: "2026-12-02T10:00:00Z",
            },
            { ref: "w_5", project: "a", state: "active", type: "task", title: "Five", updated: "2026-12-03T10:00:00Z" },
            { ref: "w_3", project: "b", state: "open", type: "bug", title: "Three", updated: "2026-11-30T10:00:00Z" },
            { ref: "w_4", project: "b", state: "open", type: "bug" },
        ]);
        const active = activeByProject(lines);

        expect(lines.map((line) => line.ref)).toEqual(["w_1", "w_2", "w_5", "w_3"]);
        expect(active.get("a")?.map((line) => [line.ref, line.worker])).toEqual([
            ["w_5", undefined],
            ["w_2", "claude 1234abcd"],
        ]);
        expect(active.get("b")).toBeUndefined();
    });
});

describe("triage rows", () => {
    test("a spotter without a title reads as harness and short id, a title stays", () => {
        const id = "3f4e9da4-89b7-462b-a99f-f730998b02a0";
        expect(spotterLabel({ spottedBy: id, spottedHarness: "claude-code" })).toBe("claude-code · 3f4e9da4");
        expect(spotterLabel({ spottedBy: id })).toBe("3f4e9da4");
        expect(spotterLabel({ spottedBy: "fix the login", spottedHarness: "codex" })).toBe("fix the login");
        expect(spotterLabel({})).toBeUndefined();
    });

    test("accept drops the Spotted: start, and two titles that differ only by it, case or dots are duplicates", () => {
        expect(acceptTitle("Spotted: invoice PDF looks wrong")).toBe("invoice PDF looks wrong");
        expect(acceptTitle("Spotted:")).toBe("Spotted:");
        const dupes = duplicateRefs([
            { ref: "a", title: "Spotted: invoice PDF looks wrong" },
            { ref: "b", title: "invoice pdf looks wrong." },
            { ref: "c", title: "Something else" },
        ]);
        expect(dupes.get("a")).toEqual(["b"]);
        expect(dupes.get("b")).toEqual(["a"]);
        expect(dupes.has("c")).toBe(false);
    });
});

describe("attention and project numbers", () => {
    const today = "2026-12-09";
    const nodes = [
        node("p", null, { type: "project", project: "web", state: "open" }),
        node("late", "p", { type: "task", project: "web", due: "2026-12-01", worker: "codex 1234abcd" }),
        node("soon", "p", { type: "bug", project: "web", due: "2026-12-12" }),
        node("far", "p", { type: "bug", project: "web", due: "2026-12-30" }),
        node("crit", "p", {
            type: "bug",
            project: "api",
            severity: "critical",
            state: "active",
            worker: "Owner · web",
        }),
        node("stuck", "p", { type: "task", project: "api", blockedBy: 2, state: "fixed" }),
        node("closed", "p", { type: "task", project: "api", due: "2026-12-01", state: "done" }),
        node("spot", "p", { type: "bug", project: "api", state: "spotted" }),
    ];

    test("late work comes first, then due this week, Critical and blocked; closed and far items stay out", () => {
        const lines = attentionLines(nodes, today);
        expect(lines.map((line) => line.ref)).toEqual(["late", "soon", "crit", "stuck"]);
        expect(lines[0]?.kinds).toEqual(["overdue"]);
        expect(lines[3]?.kinds).toEqual(["blocked"]);
    });

    test("each named project gets a row with its open, active, spotted, waiting, overdue and due-soon counts", () => {
        const stats = projectStats(nodes, ["api", "web", "quiet"], today);
        const api = stats.find((row) => row.project === "api");
        expect(api).toMatchObject({ open: 3, active: 1, spotted: 1, waits: 1, overdue: 0 });
        expect(stats.find((row) => row.project === "web")).toMatchObject({ open: 3, overdue: 1, dueSoon: 1 });
        const quiet = stats.find((row) => row.project === "quiet");
        expect(quiet).toMatchObject({ open: 0 });
        expect(quiet?.lastChange).toBeUndefined();
        expect(sortProjectStats(stats, "open").map((row) => row.project)).toEqual(["api", "web", "quiet"]);
    });

    test("the closed share comes from the project node, which counts the closed items too", () => {
        const top = node("project:api", null, {
            type: "project",
            project: "api",
            rollup: { total: 8, open: 6, states: {} },
        });
        const stats = projectStats([top, ...nodes], ["api", "quiet"], today);
        expect(stats.find((row) => row.project === "api")).toMatchObject({ closedShare: 25, total: 8, open: 3 });
        expect(stats.find((row) => row.project === "quiet")).toMatchObject({ closedShare: 0, total: 0 });
        // The web fixture has its own project node: 6 of 10 closed.
        expect(sortProjectStats(stats, "closedShare").map((row) => [row.project, row.closedShare])).toEqual([
            ["web", 60],
            ["api", 25],
            ["quiet", 0],
        ]);
    });

    test("worker cards hold the active items per worker, the gone ones first", () => {
        const active = [
            node("a1", null, {
                type: "task",
                state: "active",
                worker: "codex 1234abcd",
                stateSinceTs: "2026-12-05T00:00:00.000Z",
            }),
            node("a2", null, {
                type: "task",
                state: "active",
                worker: "claude-code 9a1f0000",
                stateSinceTs: "2026-12-07T00:00:00.000Z",
            }),
            node("a3", null, {
                type: "task",
                state: "active",
                worker: "claude-code 9a1f0000",
                stateSinceTs: "2026-12-06T00:00:00.000Z",
            }),
        ];
        const cards = workerCards(active, new Set(["a2", "a3"]));
        expect(cards.map((card) => card.worker)).toEqual(["claude-code 9a1f0000", "codex 1234abcd"]);
        expect(cards[0]).toMatchObject({ gone: true, goneClaims: 2, oldest: "2026-12-06T00:00:00.000Z" });
        expect(cards[0]?.claims.map((claim) => claim.ref)).toEqual(["a3", "a2"]);
    });

    test("my work: the owner's active items, the fixed ones, and what the owner created or spotted", () => {
        const tabs = myWork(nodes, { created: new Set(["soon", "spot"]), spotted: new Set(["spot"]) });
        expect(tabs.active.map((n) => n.ref)).toEqual(["crit"]);
        expect(tabs.waits.map((n) => n.ref)).toEqual(["stuck"]);
        expect(tabs.created.map((n) => n.ref)).toEqual(["soon"]);
        expect(tabs.spotted.map((n) => n.ref)).toEqual(["spot"]);
        expect(tabs.asked).toEqual([]);
    });

    test("my work: a wait that names the owner or me, in any case, lists under Waits for me", () => {
        const since = "2026-12-08T10:00:00.000Z";
        const waiting = [
            node("q1", null, { type: "task", state: "open", waiting: { who: "Owner", what: "answer", since } }),
            node("q2", null, { type: "task", state: "open", waiting: { who: "me", what: "decision", since } }),
            node("q3", null, { type: "task", state: "open", waiting: { who: "UX", what: "review", since } }),
            node("q4", null, { type: "task", state: "done", waiting: { who: "owner", what: "answer", since } }),
        ];
        expect(myWork(waiting, { created: new Set(), spotted: new Set() }).asked.map((n) => n.ref)).toEqual([
            "q1",
            "q2",
        ]);
    });
});

describe("activity", () => {
    function change(seq: number, extra: Partial<ChangeRow>): ChangeRow {
        return {
            seq,
            ts: "2026-12-08T10:00:00.000Z",
            item: `w_${seq}`,
            project: "web",
            kind: "edited",
            actor: "3f4e9da4-89b7-462b-a99f-f730998b02a0",
            surface: "claude-code",
            summary: "edited  title",
            ...extra,
        };
    }

    test("a state move reads as its target, a create as spotted or created", () => {
        expect(changeBucket({ kind: "moved", data: { from: "active", to: "fixed" } })).toBe("fixed");
        expect(changeBucket({ kind: "moved", data: { from: "open", to: "active" } })).toBe("claimed");
        expect(changeBucket({ kind: "created", data: { state: "spotted" } })).toBe("spotted");
        expect(changeBucket({ kind: "created", data: { state: "open" } })).toBe("created");
        expect(changeBucket({ kind: "delivered", data: undefined })).toBe("other");
    });

    test("an actor without a title reads as harness and short id; the owner as Owner and the surface", () => {
        expect(changeActorLabel({ actor: "3f4e9da4-89b7-462b-a99f-f730998b02a0", surface: "codex" })).toBe(
            "codex · 3f4e9da4"
        );
        expect(changeActorLabel({ actor: "owner", surface: "web" })).toBe("Owner · web");
        expect(changeActorLabel({ actor: "fix the login" })).toBe("fix the login");
    });

    test("the digest counts the others' changes per bucket and leaves the owner's out", () => {
        const digest = digestOf([
            change(1, { kind: "moved", data: { to: "fixed" } }),
            change(2, { kind: "moved", data: { to: "fixed" }, item: "w_1" }),
            change(3, { kind: "created", data: { state: "spotted" }, project: "api" }),
            change(4, { actor: "owner", surface: "web" }),
        ]);
        expect(digest).toMatchObject({ total: 3, items: 2, own: 1, projects: { web: 2, api: 1 } });
        expect(digest.lines).toEqual([
            { bucket: "fixed", count: 2, items: 1 },
            { bucket: "spotted", count: 1, items: 1 },
        ]);
    });

    test("the stored last look reads back, and junk reads as none", () => {
        expect(parseSeen('{"seq":12,"ts":"2026-12-08T10:00:00.000Z"}')).toEqual({
            seq: 12,
            ts: "2026-12-08T10:00:00.000Z",
        });
        expect(parseSeen("{nope")).toBeUndefined();
        expect(parseSeen('{"seq":-1,"ts":"x"}')).toBeUndefined();
        expect(parseSeen(null)).toBeUndefined();
    });
});

describe("the sidebar's projects", () => {
    test("the order named first, then the rest; a hidden one stays out unless it is open", () => {
        const all = ["api", "web", "infra", "mobile"];
        expect(orderProjects(all, { order: ["infra", "gone", "api"], hidden: ["web"] })).toEqual([
            "infra",
            "api",
            "mobile",
        ]);
        expect(orderProjects(all, { order: [], hidden: ["web"] }, "web")).toEqual(all);
        expect(moveProject(all, [], "infra", -1)).toEqual(["api", "infra", "web", "mobile"]);
        expect(moveProject(all, ["mobile"], "mobile", -1)).toEqual(["mobile", "api", "web", "infra"]);
    });

    test("counts come from the project nodes; the tab counts what waits or what is open", () => {
        const counts = projectCounts({
            nodes: [
                node("project:api", null, {
                    type: "project",
                    project: "api",
                    rollup: { total: 9, open: 5, states: { fixed: 2 } },
                }),
                node("project:web", null, {
                    type: "project",
                    project: "web",
                    rollup: { total: 3, open: 1, states: {} },
                }),
                node("a", "project:api", { type: "task", project: "api" }),
            ],
            truncated: false,
        });
        expect(counts.get("api")).toEqual({ open: 5, waits: 2 });
        expect(titleCount(counts, "waits")).toBe(2);
        expect(titleCount(counts, "open")).toBe(6);
        expect(titleCount(counts, "none")).toBe(0);
    });
});

describe("the workers page", () => {
    test("last seen is the worker's own newest journal line, by harness and session or by the owner's surface", () => {
        const changes = [
            { ts: "2026-12-08T10:00:00.000Z", actor: "3f4e9da4-89b7-462b-a99f-f730998b02a0", surface: "claude-code" },
            { ts: "2026-12-08T12:00:00.000Z", actor: "3f4e9da4-89b7-462b-a99f-f730998b02a0", surface: "claude-code" },
            { ts: "2026-12-08T13:00:00.000Z", actor: "3f4e9da4-89b7-462b-a99f-f730998b02a0", surface: "codex" },
            { ts: "2026-12-08T14:00:00.000Z", actor: "owner", surface: "web" },
        ];
        expect(workerLastSeen(changes, "claude-code 3f4e9da4")).toBe("2026-12-08T12:00:00.000Z");
        expect(workerLastSeen(changes, "Owner · web")).toBe("2026-12-08T14:00:00.000Z");
        expect(workerLastSeen(changes, "Owner · cli")).toBeUndefined();
        expect(workerLastSeen(changes, "grok 0000aaaa")).toBeUndefined();
        expect(workerAnchor("Owner · web")).toBe("worker-owner-web");
    });
});

describe("epic nesting across other items", () => {
    test("an epic under a feature of an epic is indented under that epic", () => {
        const one = (ref: string, above: string | null, type: string, match: boolean) =>
            ({ ref, above, type, match, title: ref, rollup: { total: 0, open: 0, states: {} } }) as OutlineNode;
        const lines = epicLines({
            nodes: [one("a", null, "epic", true), one("f", "a", "feature", false), one("b", "f", "epic", true)],
            truncated: false,
        });

        expect(lines.map((line) => [line.ref, line.depth])).toEqual([
            ["a", 0],
            ["b", 1],
        ]);
    });
});

describe("the rows a triage write took", () => {
    const rows = [{ ref: "A" }, { ref: "B" }];
    const taken = { readAt: 1, refs: new Set(["A"]) };

    test("are hidden on the read the write was made on, and a newer read shows what it lists", () => {
        expect(withoutTaken(rows, taken, 1).map((row) => row.ref)).toEqual(["B"]);
        expect(withoutTaken(rows, taken, 2).map((row) => row.ref)).toEqual(["A", "B"]);
    });
});
