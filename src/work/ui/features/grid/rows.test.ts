import { describe, expect, test } from "bun:test";
import { pathSteps } from "@app/work/ui/components/item-path";
import { batchDone, bulkApplies, callsByProject, planEdits, stateInverse } from "@app/work/ui/features/filters/bulk";
import { gridColumns, gridFeatures } from "@app/work/ui/features/grid/columns";
import { scratchFor } from "@app/work/ui/features/grid/open-rows";
import {
    columnStates,
    dropMove,
    dueBucket,
    expandedOf,
    filterKey,
    type GridItem,
    groupsAbove,
    inBucketOrder,
    itemCountWords,
    itemRows,
    listItems,
    movedColumns,
    nextOverrides,
    nextSort,
    parentOf,
    refChars,
    refLabel,
    refsBelow,
    snoozedWords,
    sortingOf,
    sortParam,
    stepMove,
    ticksOf,
    toggledColumns,
    toggledSelection,
    treeItems,
    withMoved,
    withStep,
    withVisible,
    withWidth,
    zoneAt,
} from "@app/work/ui/features/grid/rows";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { useTable } from "@tanstack/react-table";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

function node(ref: string, depth: number, above: string | null, extra: Partial<OutlineNode> = {}): OutlineNode {
    return {
        ref,
        state: "open",
        type: "task",
        title: ref,
        project: "demo",
        key: ref,
        above,
        via: above === null ? "root" : "parent",
        depth,
        children: 0,
        rollup: { total: 0, open: 0, states: {} },
        match: true,
        tags: [],
        updatedTs: "2026-12-07T12:00:00.000Z",
        createdTs: "2026-12-07T12:00:00.000Z",
        stateSinceTs: "2026-12-07T12:00:00.000Z",
        blockedBy: 0,
        blocks: 0,
        ready: false,

        ...extra,
    };
}

/** w_e holds w_a (with w_a1 under it) and w_b; w_c is a second root. A four-level chain: w_e > w_a > w_a1 > w_a1x. */
function nodes(): OutlineNode[] {
    return [
        node("w_e", 0, null, { type: "epic", children: 2 }),
        node("w_a", 1, "w_e", { key: "w_e>w_a", children: 1 }),
        node("w_a1", 2, "w_a", { key: "w_e>w_a>w_a1", children: 1 }),
        node("w_a1x", 3, "w_a1", { key: "w_e>w_a>w_a1>w_a1x" }),
        node("w_b", 1, "w_e", { key: "w_e>w_b" }),
        node("w_c", 0, null),
    ];
}

function find(items: readonly GridItem[], ref: string): GridItem {
    for (const item of items) {
        if (item.node.ref === ref) {
            return item;
        }

        const below = item.subRows.length > 0 ? findMaybe(item.subRows, ref) : undefined;

        if (below !== undefined) {
            return below;
        }
    }

    throw new Error(`no row ${ref}`);
}

function findMaybe(items: readonly GridItem[], ref: string): GridItem | undefined {
    try {
        return find(items, ref);
    } catch {
        // Not in this branch: the caller looks in the next one.
        return undefined;
    }
}

describe("treeItems and listItems", () => {
    test("the pre-order list becomes a tree with every level", () => {
        const items = treeItems(nodes());
        expect(items.map((item) => item.node.ref)).toEqual(["w_e", "w_c"]);
        expect(find(items, "w_e").subRows.map((item) => item.node.ref)).toEqual(["w_a", "w_b"]);
        expect(find(items, "w_a1").subRows.map((item) => item.node.ref)).toEqual(["w_a1x"]);
    });

    test("the list keeps each matching item once and drops the path nodes", () => {
        const list = listItems([
            node("w_e", 0, null, { match: false }),
            node("w_a", 1, "w_e", { key: "w_e>w_a" }),
            node("w_h", 0, null, { type: "handoff" }),
            node("w_a", 1, "w_h", { key: "w_h>w_a", via: "member" }),
        ]);
        expect(list.map((item) => item.node.key)).toEqual(["w_e>w_a", "w_h"]);
    });
});

describe("open set", () => {
    test("rows open down to the setting's depth, and path nodes open too", () => {
        const items = treeItems(nodes());
        expect(expandedOf(items, {}, 1)).toEqual({ w_e: true });
        expect(expandedOf(items, {}, 2)).toEqual({ w_e: true, "w_e>w_a": true });

        const filtered = treeItems(nodes().map((n) => (n.ref === "w_a1x" ? n : { ...n, match: false })));
        expect(Object.keys(expandedOf(filtered, {}, 0))).toEqual(["w_e", "w_e>w_a", "w_e>w_a>w_a1"]);
    });

    test("a change records only what differs from the default", () => {
        const items = treeItems(nodes());
        const opened = nextOverrides(items, {}, 1, { w_e: true, "w_e>w_a": true });
        expect(opened).toEqual({ "w_e>w_a": true });
        expect(nextOverrides(items, opened, 1, { w_e: true })).toEqual({});
        expect(nextOverrides(items, {}, 1, {})).toEqual({ w_e: false });
        expect(nextOverrides(items, {}, 1, true)).toEqual({ "w_e>w_a": true, "w_e>w_a>w_a1": true });
    });

    test("only the filter keys make a filtered view", () => {
        expect(filterKey({ closed: true, under: "w_e" })).toBeUndefined();
        expect(filterKey({ q: "leaf", state: ["active"] })).toBe('q="leaf"&state=["active"]');
    });
});

describe("ticks", () => {
    test("a parent is some while part of its rows are selected, all when every one is", () => {
        const items = treeItems(nodes());
        const some = ticksOf(items, new Set(["w_a1x"]));
        expect(some.get("w_e")).toBe("some");
        expect(some.get("w_e>w_a>w_a1>w_a1x")).toBe("all");
        expect(some.get("w_c")).toBe("none");

        const all = ticksOf(items, new Set(["w_a", "w_a1", "w_a1x"]));
        expect(all.get("w_e>w_a")).toBe("all");
        expect(all.get("w_e")).toBe("some");
    });

    test("a tick on a parent selects or clears its whole subtree", () => {
        const item = find(treeItems(nodes()), "w_a");
        expect([...toggledSelection(new Set(["w_c"]), item, "some")].sort()).toEqual(["w_a", "w_a1", "w_a1x", "w_c"]);
        expect([...toggledSelection(new Set(["w_a", "w_a1", "w_a1x"]), item, "all")]).toEqual([]);
    });
});

describe("a long chain of rows", () => {
    test("every ref below comes back, the top first, without a stack overflow", () => {
        const length = 100_000;
        let top: GridItem = { node: node(`w_${length - 1}`, 0, null), subRows: [] };

        for (let index = length - 2; index >= 0; index--) {
            top = { node: node(`w_${index}`, 0, null), subRows: [top] };
        }

        const refs = refsBelow(top);
        expect(refs.length).toBe(length);
        expect([refs[0], refs[1], refs.at(-1)]).toEqual(["w_0", "w_1", `w_${length - 1}`]);
    });

    test("siblings keep their order, each with its rows before the next", () => {
        const item = (ref: string, subRows: GridItem[] = []): GridItem => ({ node: node(ref, 0, null), subRows });
        const top = item("a", [item("b", [item("c")]), item("d")]);
        expect(refsBelow(top)).toEqual(["a", "b", "c", "d"]);
    });
});

describe("drops", () => {
    test("the zone follows the pointer's place on the row", () => {
        expect(zoneAt(102, 100, 32)).toBe("before");
        expect(zoneAt(116, 100, 32)).toBe("into");
        expect(zoneAt(130, 100, 32)).toBe("after");
    });

    test("each drop is one move with the parent", () => {
        const items = treeItems(nodes());
        const c = find(items, "w_c");
        const b = find(items, "w_b");
        const e = find(items, "w_e");
        expect(dropMove(c, b, "before", false)).toEqual({ ref: "w_c", parent: "w_e", before: "w_b" });
        expect(dropMove(c, b, "after", false)).toEqual({ ref: "w_c", parent: "w_e", after: "w_b" });
        expect(dropMove(c, b, "into", false)).toEqual({ ref: "w_c", parent: "w_b" });
        expect(dropMove(c, e, "into", true)).toEqual({ ref: "w_c", parent: "w_e", after: "w_b" });
        expect(dropMove(c, e, "after", true)).toEqual({ ref: "w_c", parent: "w_e", before: "w_a" });
        expect(dropMove(b, e, "before", false)).toEqual({ ref: "w_b", parent: null, before: "w_e" });
        // Two roots: the outline does not know a root's parent, so the move keeps it.
        expect(dropMove(find(items, "w_c"), e, "before", false)).toEqual({ ref: "w_c", before: "w_e" });
    });

    test("alt and an arrow move a row one place among its plan siblings", () => {
        const items = treeItems(nodes());
        expect(stepMove(items, "w_e>w_b", -1)).toEqual({ ref: "w_b", parent: "w_e", before: "w_a" });
        expect(stepMove(items, "w_e>w_a", 1)).toEqual({ ref: "w_a", parent: "w_e", after: "w_b" });
        expect(stepMove(items, "w_e>w_a", -1)).toBeUndefined();
        expect(stepMove(items, "w_e>w_b", 1)).toBeUndefined();
        expect(stepMove(items, "w_c", -1)).toEqual({ ref: "w_c", before: "w_e" });
        expect(stepMove(items, "w_nowhere", 1)).toBeUndefined();
    });

    test("a member of a handoff keeps its slot, and its neighbours step over it", () => {
        const items = treeItems([
            node("w_e", 0, null, { type: "epic", children: 3 }),
            node("w_a", 1, "w_e", { key: "w_e>w_a" }),
            node("h_x", 1, "w_e", { type: "handoff", key: "w_e>h_x", children: 1 }),
            node("w_a", 2, "h_x", { key: "w_e>h_x>w_a", via: "member", slot: "t1" }),
            node("w_m", 1, "w_e", { key: "w_e>w_m", via: "member", slot: "t2" }),
            node("w_b", 1, "w_e", { key: "w_e>w_b" }),
        ]);
        expect(stepMove(items, "w_e>h_x>w_a", 1)).toBeUndefined();
        expect(stepMove(items, "w_e>w_b", -1)).toEqual({ ref: "w_b", parent: "w_e", before: "h_x" });
    });

    test("a task under its handoff shows its slot in the tree, and the ref column fits the longest ref shown", () => {
        const member = node("h_x:prometheus", 1, "h_x", {
            key: "h_x>h_x:prometheus",
            via: "member",
            slot: "prometheus",
        });
        const rows = [node("h_x", 0, null, { type: "handoff" }), member, node("w_abcdefgh", 0, null)];
        expect(refLabel(member, "tree")).toBe("prometheus");
        expect(refLabel(member, "list")).toBe("h_x:prometheus");
        expect(refChars(rows, "tree")).toBe(10);
        expect(refChars(rows, "list")).toBe(14);
        // A ref longer than the column shows its slot, also in the list and on its plan row.
        const long = node("h_ziwk6xhv:prometheus-unit", 0, null);
        expect(refLabel(long, "list")).toBe("prometheus-unit");
        expect(refLabel(node("h_5clob2jn:t12", 0, null), "list")).toBe("h_5clob2jn:t12");
    });

    test("a drop onto itself or a row under it is refused", () => {
        const items = treeItems(nodes());
        const a = find(items, "w_a");
        expect(dropMove(a, a, "into", true)).toBeUndefined();
        expect(dropMove(a, find(items, "w_a1x"), "into", false)).toBeUndefined();
    });
});

describe("sort and columns", () => {
    test("the URL's sort reads and writes the table's state", () => {
        expect(sortingOf("-due")).toEqual([{ id: "due", desc: true }]);
        expect(sortingOf("nothing")).toEqual([]);
        expect(sortParam([{ id: "title", desc: false }])).toBe("title");
        expect([nextSort(undefined, "due"), nextSort("due", "due"), nextSort("-due", "due")]).toEqual([
            "due",
            "-due",
            undefined,
        ]);
    });

    test("the time columns sort: closed newest first, a wait oldest first, and the address keeps them", () => {
        expect(nextSort(undefined, "closed")).toBe("-closed");
        expect(nextSort(undefined, "waitingSince")).toBe("waitingSince");
        expect(sortingOf("-snoozedUntil")).toEqual([{ id: "snoozedUntil", desc: true }]);
    });

    test("columns show, hide and move, and the title stays", () => {
        expect(toggledColumns(["ref", "title"], "title", false)).toEqual(["ref", "title"]);
        expect(toggledColumns(["ref", "title"], "ref", false)).toEqual(["title"]);
        expect(toggledColumns(["title"], "due", true)).toEqual(["title", "due"]);
        expect(movedColumns(["state", "due", "updated"], "due", -1)).toEqual(["due", "state", "updated"]);
        expect(movedColumns(["state", "due"], "state", -1)).toEqual(["state", "due"]);
    });
});

describe("sort by several keys", () => {
    test("a plain press sorts by one column, Shift adds and turns a key", () => {
        expect(nextSort(undefined, "updated")).toBe("-updated");
        expect(nextSort("-severity,due", "due")).toBe("due");
        expect(nextSort("-severity", "due", true)).toBe("-severity,due");
        expect(nextSort("-severity,due", "due", true)).toBe("-severity,-due");
        expect(nextSort("-severity,-due", "due", true)).toBe("-severity");
        expect(sortingOf("-severity,due")).toEqual([
            { id: "severity", desc: true },
            { id: "due", desc: false },
        ]);
    });
});

describe("column states", () => {
    const defaults = [
        { id: "type", visible: true },
        { id: "title", visible: true },
        { id: "due", visible: false },
    ];

    test("an older store's shown list is read, new columns come hidden, the title always shows", () => {
        const states = columnStates(defaults, ["title", "due"], defaults);
        expect(states.slice(0, 3)).toEqual([
            { id: "title", visible: true },
            { id: "due", visible: true },
            { id: "type", visible: false },
        ]);
        expect(states.find((column) => column.id === "created")).toEqual({ id: "created", visible: false });
        expect(columnStates([{ id: "title", visible: false }], [], defaults)[0]).toEqual({
            id: "title",
            visible: true,
        });
    });

    test("show, move, step and size keep every other column as it was", () => {
        const states = columnStates(defaults, ["type", "title"], defaults).slice(0, 3);
        expect(withVisible(states, "due", true)[2]).toEqual({ id: "due", visible: true });
        expect(withVisible(states, "title", false)[1]).toEqual({ id: "title", visible: true });
        expect(withMoved(states, "due", "type").map((column) => column.id)).toEqual(["due", "type", "title"]);
        expect(withStep(withVisible(states, "due", true), "due", -1).map((column) => column.id)).toEqual([
            "type",
            "due",
            "title",
        ]);
        expect(withWidth(states, "type", 5)[0]).toEqual({ id: "type", visible: true, width: 40 });
        expect(withWidth(withWidth(states, "type", 120), "type", undefined)[0]).toEqual({ id: "type", visible: true });
    });
});

describe("bulk edits", () => {
    const items = [
        node("w_a", 1, "w_e", { severity: "high" }),
        node("w_b", 1, "w_e", { severity: "low", due: "2026-12-10" }),
        node("w_c", 0, null),
    ];

    test("a parent comes from the row placed under it", () => {
        expect(parentOf(items[0])).toBe("w_e");
        expect(parentOf(items[2])).toBeUndefined();
    });

    test("only the items that change get a step, each with the value that takes it back", () => {
        const steps = planEdits({ field: "severity", value: "high" }, items);
        expect(steps.map((step) => [step.params, step.inverse])).toEqual([
            [
                { ref: "w_b", severity: "high" },
                { ref: "w_b", severity: "low" },
            ],
            [
                { ref: "w_c", severity: "high" },
                { ref: "w_c", severity: null },
            ],
        ]);
    });

    test("a shift moves only the dates an item has", () => {
        expect(planEdits({ field: "shift", days: 3 }, items)).toEqual([
            {
                ref: "w_b",
                project: "demo",
                params: { ref: "w_b", due: "2026-12-13" },
                inverse: { ref: "w_b", due: "2026-12-10" },
            },
        ]);
    });

    test("a state verb applies only where the state allows it", () => {
        expect(bulkApplies("finish", { state: "open", type: "task", via: "parent" })).toBe(true);
        expect(bulkApplies("finish", { state: "done", type: "task", via: "parent" })).toBe(false);
        expect(bulkApplies("reopen", { state: "open", type: "task", via: "parent" })).toBe(false);
    });

    test("the writes of a bulk action group by project in their order, for one batch call each", () => {
        const calls = [
            { project: "web", method: "edit", params: { ref: "w_a" } },
            { project: "api", method: "edit", params: { ref: "w_b" } },
            { project: "web", method: "edit", params: { ref: "w_c" } },
        ];

        expect(
            callsByProject(calls).map(([project, group]) => [project, group.map((call) => call.params.ref)])
        ).toEqual([
            ["web", ["w_a", "w_c"]],
            ["api", ["w_b"]],
        ]);
    });

    test("a refused batch counts the calls the store ran before the one that failed", () => {
        const stopped = { code: "BATCH_STOPPED", message: "Call 3 (edit) failed; the rest did not run." };

        expect(batchDone([stopped, { code: "BAD_TRANSITION", message: "no" }])).toBe(2);
        expect(batchDone([{ code: "BAD_TRANSITION", message: "no" }])).toBe(0);
    });

    test("a claim is taken back with a release and a finish with a reopen; a reopen has no inverse", () => {
        expect(stateInverse("claim", "w_a")).toEqual({ method: "release", params: { ref: "w_a" } });
        expect(stateInverse("finish", "w_a")?.method).toBe("reopen");
        expect(stateInverse("reopen", "w_a")).toBeUndefined();
    });
});

describe("due groups", () => {
    test("late and due today come from the shared verdict; a closed item's gone day is past", () => {
        const now = new Date(2026, 11, 15, 12, 0);

        expect(dueBucket("2026-12-10", "open", now)).toBe("overdue");
        expect(dueBucket("2026-12-10", "done", now)).toBe("past");
        expect(dueBucket("2026-12-15", "active", now)).toBe("today");
        expect(dueBucket("2026-12-18", "open", now)).toBe("week");
        expect(dueBucket("2027-01-20", "open", now)).toBe("later");
        expect(dueBucket(undefined, "open", now)).toBe("");
    });
});

describe("where a row hangs", () => {
    test("the path names the parents from the top, stops at the root the view is under, and is empty at the top", () => {
        const all = nodes();
        const byRef = new Map(all.map((entry) => [entry.ref, entry]));
        const deep = all.find((entry) => entry.ref === "w_a1x");
        const top = all.find((entry) => entry.ref === "w_c");

        const refs = (node: OutlineNode, root?: string): string[] =>
            pathSteps(node, byRef, root).map((step) => step.ref);

        expect(deep === undefined ? [] : refs(deep)).toEqual(["w_e", "w_a", "w_a1"]);
        expect(deep === undefined ? [] : refs(deep, "w_e")).toEqual(["w_a", "w_a1"]);
        expect(top === undefined ? ["?"] : refs(top)).toEqual([]);
    });
});

describe("the open rows of a filtered view", () => {
    test("they belong to one project and one filter", () => {
        const scratch = { project: "demo", filter: "q=a", rows: { w_a: false } };
        expect(scratchFor(scratch, "demo", "q=a")).toBe(scratch);
        expect(scratchFor(scratch, "infra", "q=a")).toBeUndefined();
        expect(scratchFor(scratch, "demo", undefined)).toBeUndefined();
    });
});

describe("counts from a capped read", () => {
    test("a cut total is a lower bound, an exact one is not", () => {
        expect(itemCountWords(3, 12, false)).toBe("3 of 12 items");
        expect(itemCountWords(3, 12, true)).toBe("3 of 12+ items");
        expect(itemCountWords(0, 1, true)).toBe("0 of 1+ items");
        expect(itemCountWords(1, undefined, false)).toBe("1 item");
        expect(itemCountWords(3, 3, true)).toBe("3 items");
    });

    test("a cut read of the snoozed items says at least", () => {
        expect(snoozedWords(1, false)).toBe("One snoozed item is hidden until its day.");
        expect(snoozedWords(2, true)).toBe("At least 2 snoozed items are hidden until their day.");
    });
});

describe("groups by severity", () => {
    test("come from the most urgent one down, and items with none come last", () => {
        const rows = ["", "low", "critical", "high"];

        expect(inBucketOrder(rows, "severity", (severity) => severity)).toEqual(["critical", "high", "low", ""]);
    });
});

/** The sorted rows of the grid's own table, grouped by severity. */
function groupedRows(items: GridItem[]) {
    const rows: { current: ReturnType<typeof useGrouped>["rows"] } = { current: [] };
    const Probe = () => {
        rows.current = useGrouped(items).rows;
        return null;
    };
    renderToStaticMarkup(createElement(Probe));
    return rows.current;
}

function useGrouped(items: GridItem[]) {
    const table = useTable({
        features: gridFeatures,
        columns: gridColumns,
        data: items,
        getRowId: (item) => item.node.key,
        state: { grouping: ["severity"] },
    });
    return { rows: table.getSortedRowModel().rows };
}

describe("a grouped list", () => {
    const items = listItems([
        node("w_1", 0, null, { severity: "high" }),
        node("w_2", 0, null, { severity: "low" }),
        node("w_3", 0, null, { severity: "high" }),
    ]);

    test("copy and export take every item under the groups, in the order of the page", () => {
        const rows = groupedRows(items);

        expect(rows.every((row) => row.getIsGrouped())).toBe(true);
        expect(itemRows(rows).map((row) => row.original.node.ref)).toEqual(["w_1", "w_3", "w_2"]);
    });

    test("the group over a new item is found, also when the item is not the first one in it", () => {
        const rows = groupedRows(items);

        expect(groupsAbove(rows, "w_3")).toEqual([rows[0].id]);
        expect(groupsAbove(rows, "w_none")).toBeNull();
    });
});
