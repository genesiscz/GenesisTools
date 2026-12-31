import { describe, expect, test } from "bun:test";
import { faceTooltip, personRows, workerFace, workerText } from "@app/work/ui/components/worker-face";
import {
    type ChangeRow,
    changeActorLabel,
    changeBucket,
    changeWho,
    digestOf,
    moveWords,
    parseSeen,
    pointedTitles,
} from "@app/work/ui/features/activity/activity-model";
import type { SessionRow } from "@genesiscz/utils/work/sessions";
import type { OutlineNode, OutlineResult } from "@genesiscz/utils/work/tree";
import { attentionLines, myWork, projectStats, sortProjectStats, workerCards, workerLastSeen } from "./needs-model";
import {
    acceptableRefs,
    acceptRows,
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
import { actorOf, cardPasses, parseWorkersSearch, sessionPasses } from "./workers-filter";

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
            "found-untouched": 0,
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

    test("what an integration found and nobody touched comes last, and accept can still take it", () => {
        const found = [triageRow("w_f", "found-untouched"), ...rows];
        expect(triageSections(found).at(-1)?.group).toBe("found-untouched");
        expect(acceptableRefs(found, new Set(["w_f"]))).toEqual(["w_f"]);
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
                    {
                        connector: "tracker",
                        displayName: "Tracker",
                        enabled: true,
                        remoteKey: "42",
                        state: "failed",
                        url: "https://t.example/42",
                    },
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
                pairing: { connector: "tracker", displayName: "Tracker", remoteKey: "42", url: "https://t.example/42" },
                state: "failed",
            },
            {
                ref: "w_m",
                title: "Member",
                project: "demo",
                pairing: { connector: "tracker", remoteKey: "41" },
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

    test("the digest counts the others' changes per bucket, the items per project, and leaves the owner's out", () => {
        const digest = digestOf([
            change(1, { kind: "moved", data: { to: "fixed" } }),
            change(2, { kind: "moved", data: { to: "fixed" }, item: "w_1" }),
            change(3, { kind: "created", data: { state: "spotted" }, project: "api" }),
            change(4, { actor: "owner", surface: "web" }),
        ]);
        // Two changes on one item of web: the project line counts the item once, as the head's "2 items" does.
        expect(digest).toMatchObject({ total: 3, items: 2, own: 1, projects: { web: 1, api: 1 } });
        expect(digest.lines).toEqual([
            { bucket: "fixed", count: 2, items: 1 },
            { bucket: "spotted", count: 1, items: 1 },
        ]);
    });

    test("a move reads in the digest's words, and a line names the item it points to and who wrote it", () => {
        expect(moveWords("open", "done")).toBe("finished it");
        expect(moveWords("active", "dropped")).toBe("dropped it");
        expect(moveWords("spotted", "open")).toBe("accepted it");
        expect(moveWords("fixed", "spotted")).toBe("moved it from fixed to spotted");
        expect(pointedTitles({ data: { kind: "parent", to: "w_p" }, toTitle: "Checkout redesign" })).toEqual(
            new Map([["w_p", "Checkout redesign"]])
        );
        expect(pointedTitles({ data: { set: { parent: "w_q" } }, toTitle: "Payment step" }).get("w_q")).toBe(
            "Payment step"
        );
        expect(pointedTitles({ data: { from: "open", to: "done" } }).size).toBe(0);
        expect(changeWho({ actor: "owner", surface: "web" })).toMatchObject({ kind: "owner", harness: "web" });
        expect(
            changeWho({
                actor: "billing cleanup",
                surface: "claude-code",
                session: "a1523c66-1111-4222-8333-944445555666",
            })
        ).toMatchObject({
            kind: "agent",
            sessionId: "a1523c66-1111-4222-8333-944445555666",
            sessionTitle: "billing cleanup",
        });
        expect(changeWho(change(1, {}))).toMatchObject({
            sessionId: "3f4e9da4-89b7-462b-a99f-f730998b02a0",
            sessionTitle: null,
        });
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

describe("one face for a worker, and the groups of the person picker (UX round 4, point 12)", () => {
    const ROWS: SessionRow[] = [
        {
            sessionId: "a1523c66-1111-4222-8333-944445555666",
            harness: "claude-code",
            harnessLabel: "Claude Code",
            title: "billing cleanup",
            project: "atlas-web",
            model: "model-a",
            lastAt: "2026-12-15T11:58:00.000Z",
            live: true,
            items: 3,
            projects: ["atlas-web"],
        },
        {
            sessionId: "485b5586-1111-4222-8333-944445555666",
            harness: "claude-code",
            harnessLabel: "Claude Code",
            title: null,
            project: null,
            model: null,
            lastAt: "2026-12-14T09:00:00.000Z",
            live: false,
            items: 1,
            projects: ["atlas-web"],
        },
        {
            sessionId: "01a1c884-1111-4222-8333-944445555666",
            harness: "codex",
            harnessLabel: "Codex",
            title: "nightly sweep",
            project: "orchard",
            model: null,
            lastAt: "2026-12-15T11:00:00.000Z",
            live: true,
            items: 0,
            projects: [],
        },
    ];

    test("a label, a whole id and a stamp find the title; an unknown session keeps its short id and invents nothing", () => {
        expect(workerFace("claude-code a1523c66", ROWS)).toMatchObject({
            kind: "session",
            title: "billing cleanup",
            sessionId: ROWS[0].sessionId,
            shortId: "a1523c66",
            label: "claude-code a1523c66",
            live: true,
        });
        expect(workerFace(ROWS[2].sessionId, ROWS)).toMatchObject({ title: "nightly sweep", label: "codex 01a1c884" });
        expect(
            workerFace(
                {
                    kind: "agent",
                    harness: "claude-code",
                    sessionId: ROWS[1].sessionId,
                    sessionTitle: "from the stamp",
                    model: "model-b",
                },
                ROWS
            )
        ).toMatchObject({ title: "from the stamp", model: "model-b", sessionId: ROWS[1].sessionId });
        expect(workerFace("claude-code 7399934a", ROWS)).toMatchObject({
            kind: "session",
            title: null,
            sessionId: null,
        });
        expect(workerFace("claude-code 7399934a", null).label).toBe("claude-code 7399934a");
        expect(workerFace("Owner · web", ROWS)).toMatchObject({ kind: "owner", text: "Owner · web" });
        // The store stamps an owner's claim "web ?": the face says the owner's words and keeps the stamp for the link.
        expect(workerFace("web ?", ROWS)).toMatchObject({ kind: "owner", text: "Owner · web", label: "web ?" });
        expect(workerText("web ?")).toBe("Owner · web");
        // The harness reads by its name with no sessions read; the label above keeps the store's word.
        expect(workerText("claude-code 7399934a")).toBe("Claude Code 7399934a");
        expect(workerFace("alice", ROWS)).toMatchObject({ kind: "name", text: "alice" });
        expect(faceTooltip(workerFace("claude-code a1523c66", ROWS))).toContain(ROWS[0].sessionId);
    });

    test("the picker lists live sessions first, then who worked here, then the words; typing finds an id or a project", () => {
        const base = {
            sessions: ROWS,
            workers: ["claude-code 485b5586", "Owner · web"],
            names: ["alice"],
            project: "atlas-web",
            needle: "",
            sessionAs: "label" as const,
            sessionsOnly: false,
        };

        expect(personRows(base).map((row) => [row.group, row.value])).toEqual([
            ["live", "claude-code a1523c66"],
            ["live", "codex 01a1c884"],
            ["before", "claude-code 485b5586"],
            ["before", "Owner · web"],
            ["before", "alice"],
            ["words", "owner"],
            ["words", "lead"],
            ["words", "worker"],
            ["words", "poster"],
        ]);
        expect(personRows({ ...base, needle: "485b" }).map((row) => row.value)).toEqual(["claude-code 485b5586"]);
        expect(
            personRows({ ...base, needle: "orchard", sessionAs: "id", sessionsOnly: true }).map((row) => row.value)
        ).toEqual([ROWS[2].sessionId]);
        expect(personRows({ ...base, sessionsOnly: true }).some((row) => row.face.kind !== "session")).toBe(false);
    });
});

describe("the Workers page filter (UX round 4, point 6)", () => {
    const session: SessionRow = {
        sessionId: "a1523c66-1111-4222-8333-944445555666",
        harness: "claude-code",
        harnessLabel: "Claude Code",
        title: "billing cleanup",
        project: "atlas-web",
        model: null,
        lastAt: "2026-12-15T11:58:00.000Z",
        live: true,
        items: 1,
        projects: ["atlas-web"],
    };
    const card = (worker: string, goneClaims = 0) => ({
        worker,
        claims: [
            {
                ref: "w_aaaa0001",
                project: "atlas-web",
                title: "a claim",
                type: "task",
                since: "2026-12-15T10:00:00.000Z",
                updated: "2026-12-15T10:00:00.000Z",
            },
        ],
        oldest: "2026-12-15T10:00:00.000Z",
        lastChange: "2026-12-15T10:00:00.000Z",
        gone: goneClaims > 0,
        goneClaims,
    });
    const all = { q: "", show: "all" as const };

    test("a long title is cut between characters, and a search still reads all of it", () => {
        const long = `${"a".repeat(118)}😀b and the last word quince\nsecond line pear`;
        const row = { ...session, title: long };
        const face = workerFace("claude-code a1523c66", [row]);
        expect(face.title).toBe(`${"a".repeat(118)}😀…`);
        const named = card("claude-code a1523c66");

        for (const q of ["quince", "second line pear"]) {
            expect(cardPasses(named, face, { ...all, q })).toBe(true);
            expect(
                personRows({ sessions: [row], workers: [], names: [], needle: q, sessionAs: "id", sessionsOnly: true })
            ).toHaveLength(1);
        }

        expect(cardPasses(named, face, { ...all, actor: long })).toBe(true);
    });

    test("the address keeps only the filters it knows, so an old or a hand-made link still opens", () => {
        expect(
            parseWorkersSearch({ q: "claude-code a1523c66", show: "live", harness: "codex", project: "atlas-web" })
        ).toEqual({
            q: "claude-code a1523c66",
            show: "live",
            harness: "codex",
            project: "atlas-web",
        });
        expect(parseWorkersSearch({ q: "  ", show: "everything", extra: 1 })).toEqual({});
    });

    test("a worker passes by its label, its title or its id; live keeps the owner and live sessions; gone keeps gone claims", () => {
        const named = card("claude-code a1523c66");
        const face = workerFace(named.worker, [session]);
        const unknown = card("codex 01a1c884", 1);
        const unknownFace = workerFace(unknown.worker, [session]);
        const owner = card("Owner · web");
        const ownerFace = workerFace(owner.worker, [session]);

        expect(cardPasses(named, face, { ...all, q: "claude-code a1523c66" })).toBe(true);
        expect(cardPasses(named, face, { ...all, q: "BILLING" })).toBe(true);
        expect(cardPasses(named, face, { ...all, q: "a1523c66-1111" })).toBe(true);
        expect(cardPasses(unknown, unknownFace, { ...all, q: "billing" })).toBe(false);
        expect(cardPasses(owner, ownerFace, { ...all, show: "live" })).toBe(true);
        expect(cardPasses(unknown, unknownFace, { ...all, show: "live" })).toBe(false);
        expect(cardPasses(unknown, unknownFace, { ...all, show: "gone" })).toBe(true);
        expect(cardPasses(named, face, { ...all, show: "gone" })).toBe(false);
        expect(cardPasses(named, face, { ...all, harness: "codex" })).toBe(false);
        expect(cardPasses(owner, ownerFace, { ...all, harness: "owner" })).toBe(true);
        expect(cardPasses(named, face, { ...all, project: "orchard" })).toBe(false);
    });

    test("Who names one worker by its label, its whole session id or owner, the parameter the Activity page takes", () => {
        expect(parseWorkersSearch({ actor: "claude-code a1523c66" })).toEqual({ actor: "claude-code a1523c66" });
        const named = card("claude-code a1523c66");
        const face = workerFace(named.worker, [session]);
        const owner = card("Owner · web");
        const ownerFace = workerFace(owner.worker, [session]);
        expect(cardPasses(named, face, { ...all, actor: "claude-code a1523c66" })).toBe(true);
        expect(cardPasses(named, face, { ...all, actor: session.sessionId })).toBe(true);
        expect(cardPasses(owner, ownerFace, { ...all, actor: "claude-code a1523c66" })).toBe(false);
        expect(cardPasses(owner, ownerFace, { ...all, actor: "owner" })).toBe(true);
        expect(sessionPasses(session, { ...all, actor: "claude-code a1523c66" })).toBe(true);
        expect(sessionPasses(session, { ...all, actor: "codex 01a1c884" })).toBe(false);
        expect(actorOf(named, face)).toBe(session.sessionId);
        expect(actorOf(owner, ownerFace)).toBe("owner");
    });

    test("a session that holds nothing passes by its words, harness, project and life, and never in the gone view", () => {
        expect(sessionPasses(session, { ...all, q: "claude-code a1523c66" })).toBe(true);
        expect(sessionPasses(session, { ...all, show: "live", project: "atlas-web" })).toBe(true);
        expect(sessionPasses({ ...session, live: null }, { ...all, show: "live" })).toBe(false);
        expect(sessionPasses(session, { ...all, show: "gone" })).toBe(false);
        expect(sessionPasses(session, { ...all, harness: "codex" })).toBe(false);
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

describe("accept from triage", () => {
    test("a clear that failed is finished by the next try, and each try takes its undo first", async () => {
        const steps: string[] = [];
        const state = { accepted: false, failClear: true };
        const choice = { type: "bug" as const, severity: undefined, parent: undefined, title: "" };
        const before = [triageRow("w_a", "spotted", { severity: "high" })];
        const writes = {
            accept: async () => {
                const noop = state.accepted;
                state.accepted = true;
                return noop;
            },
            retitle: async () => {},
            move: async () => {},
            clearSeverity: async (ref: string) => {
                if (state.failClear) {
                    state.failClear = false;
                    throw new Error("the store is busy");
                }

                steps.push(`clear ${ref}`);
            },
            record: (done: { accepted: boolean }) => void steps.push(`undo entry, accepted ${done.accepted}`),
        };

        await expect(acceptRows({ refs: ["w_a"], before, choice, writes })).rejects.toThrow("busy");
        expect(await acceptRows({ refs: ["w_a"], before, choice, writes })).toBe(true);
        expect(steps).toEqual(["undo entry, accepted true", "undo entry, accepted false", "clear w_a"]);
    });
});
