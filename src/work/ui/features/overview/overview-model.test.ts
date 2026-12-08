import { describe, expect, test } from "bun:test";
import type { OutlineNode, OutlineResult } from "@genesiscz/utils/work/tree";
import {
    acceptableRefs,
    activeByProject,
    confirmableRefs,
    epicLines,
    itemLines,
    pairingIssues,
    type TriageRow,
    triageCounts,
    triageSections,
} from "./overview-model";

function triageRow(ref: string, group: TriageRow["group"], extra: Partial<TriageRow> = {}): TriageRow {
    return { ref, group, type: "bug", state: "spotted", title: `Title ${ref}`, next: [], ...extra };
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
