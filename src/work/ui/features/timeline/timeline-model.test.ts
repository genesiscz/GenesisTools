import { describe, expect, test } from "bun:test";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import {
    buildRows,
    criticalPath,
    datedNodes,
    dayOf,
    dragSpan,
    drawnSpan,
    groupByWorker,
    isoOf,
    markOf,
    NOBODY,
    rowWindow,
    scaleMarks,
    scaleWindow,
    scheduleConflicts,
    snapSpan,
    spanDates,
    spanLabel,
    timelineRange,
} from "./timeline-model";

function node(ref: string, depth: number, extra: Partial<OutlineNode> = {}): OutlineNode {
    return {
        ref,
        state: "open",
        type: "task",
        title: ref,
        project: "demo",
        key: ref,
        above: null,
        via: depth === 0 ? "root" : "parent",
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

const day = (iso: string): number => {
    const value = dayOf(iso);

    if (value === undefined) {
        throw new Error(`not a day: ${iso}`);
    }

    return value;
};

describe("days", () => {
    test("a day string round-trips, and a day that does not exist is refused", () => {
        expect(isoOf(day("2026-12-08"))).toBe("2026-12-08");
        expect(day("2027-01-01") - day("2026-12-31")).toBe(1);
        expect(dayOf("2026-02-31")).toBeUndefined();
        expect(dayOf("2026-12-8")).toBeUndefined();
        expect(dayOf(undefined)).toBeUndefined();
    });
});

describe("marks", () => {
    test("a start and a due day make a bar, a due day alone a marker, the rest nothing", () => {
        expect(markOf({ start: "2026-12-08", due: "2026-12-12" })).toEqual({
            kind: "bar",
            start: day("2026-12-08"),
            end: day("2026-12-12"),
        });
        expect(markOf({ due: "2026-12-22" })).toEqual({ kind: "marker", day: day("2026-12-22") });
        expect(markOf({ start: "2026-12-08" })).toEqual({ kind: "none" });
        expect(markOf({})).toEqual({ kind: "none" });
    });

    test("a start on the due day is a milestone, which writes both days when it moves", () => {
        expect(markOf({ start: "2026-12-22", due: "2026-12-22" })).toEqual({
            kind: "marker",
            day: day("2026-12-22"),
            both: true,
        });
        const origin = day("2026-12-07");
        expect(spanDates(origin, { start: 15, len: 0 }, true)).toEqual({ start: "2026-12-22", due: "2026-12-22" });
        expect(spanLabel(origin, { start: 15, len: 0 }, true)).toBe("On Dec 22");
    });
});

describe("buildRows", () => {
    const nodes = [
        node("epic", 1),
        node("data", 2, { rollup: { total: 2, open: 1, states: { done: 1, open: 1 } } }),
        node("read", 3, { start: "2026-12-08", due: "2026-12-12", state: "done" }),
        node("place", 3, { start: "2026-12-10", due: "2026-12-18" }),
        node("notes", 2, { due: "2026-12-22" }),
        node("loose", 2),
    ];

    test("a parent spans every dated node below it, and indentation starts at zero", () => {
        const rows = buildRows(nodes, new Set());
        const byRef = new Map(rows.map((row) => [row.node.ref, row]));

        expect(rows.map((row) => row.indent)).toEqual([0, 1, 2, 2, 1, 1]);
        expect(byRef.get("data")?.span).toEqual({ start: day("2026-12-08"), end: day("2026-12-18") });
        expect(byRef.get("epic")?.span).toEqual({ start: day("2026-12-08"), end: day("2026-12-22") });
        expect(byRef.get("loose")?.span).toBeUndefined();
        expect(byRef.get("data")?.done).toBe(0.5);
        expect(byRef.get("read")?.done).toBe(1);
        expect(byRef.get("data")?.parent).toBe(true);
        expect(byRef.get("read")?.parent).toBe(false);
    });

    test("an open item due before today is late; a done one is not", () => {
        const rows = buildRows(nodes, new Set(), { today: day("2026-12-20") });
        const byRef = new Map(rows.map((row) => [row.node.ref, row]));

        expect(byRef.get("place")?.late).toBe(true);
        expect(byRef.get("read")?.late).toBe(false);
        expect(byRef.get("notes")?.late).toBe(false);
    });

    test("with derive on, a parent without dates takes its children's span as a bar and loses the thin line", () => {
        const rows = buildRows(nodes, new Set(), { derive: true });
        const data = rows.find((row) => row.node.ref === "data");

        expect(data?.mark).toEqual({ kind: "bar", start: day("2026-12-08"), end: day("2026-12-18"), derived: true });
        expect(data?.span).toBeUndefined();
        expect(buildRows(nodes, new Set()).find((row) => row.node.ref === "data")?.mark).toEqual({ kind: "none" });
    });

    test("derive leaves a parent with only a start as it is: it has a date of its own", () => {
        const started = nodes.map((entry) => (entry.ref === "data" ? { ...entry, start: "2026-12-09" } : entry));
        const data = buildRows(started, new Set(), { derive: true }).find((row) => row.node.ref === "data");

        expect(data?.mark).not.toHaveProperty("derived");
        expect(data?.span).toBeDefined();
    });

    test("a folded parent hides the nodes below it and keeps its span", () => {
        const rows = buildRows(nodes, new Set(["data"]));

        expect(rows.map((row) => row.node.ref)).toEqual(["epic", "data", "notes", "loose"]);
        expect(rows[1].collapsed).toBe(true);
        expect(rows[1].span).toEqual({ start: day("2026-12-08"), end: day("2026-12-18") });
    });
});

describe("schedule", () => {
    test("an open child due after its parent's due day and an item that starts before its blocker is due conflict", () => {
        const nodes = [
            node("epic", 0, { type: "epic", title: "Localize", due: "2026-12-18" }),
            node("late", 1, { due: "2027-01-06" }),
            node("fine", 1, { due: "2026-12-10" }),
            node("closed", 1, { due: "2027-01-06", state: "done" }),
            node("blocker", 0, { title: "API", due: "2026-12-20" }),
            node("blocked", 0, { start: "2026-12-15", due: "2026-12-30" }),
        ];
        const conflicts = scheduleConflicts(nodes, [{ from: "blocker", to: "blocked" }]);

        expect(conflicts.get("late")).toBe('Ends 19 days after its epic "Localize"');
        expect(conflicts.has("fine")).toBe(false);
        expect(conflicts.has("closed")).toBe(false);
        expect(conflicts.get("blocked")).toBe('Starts Dec 15, before its blocker "API" is due Dec 20');
        expect(buildRows(nodes, new Set(), { conflicts }).find((row) => row.node.ref === "late")?.conflict).toContain(
            "19 days"
        );
    });

    test("the critical path follows the blocker that ends last, back from the item that ends last", () => {
        const ends = new Map([
            ["a", 10],
            ["b", 14],
            ["c", 20],
            ["d", 30],
        ]);
        const links = [
            { from: "a", to: "c" },
            { from: "b", to: "c" },
            { from: "c", to: "d" },
            { from: "x", to: "d" },
        ];

        expect([...criticalPath(ends, links)].sort()).toEqual(["b>c", "c>d"]);
        expect(criticalPath(ends, []).size).toBe(0);
    });

    test("grouped by worker, each worker heads its items and the unclaimed come last", () => {
        const grouped = groupByWorker([
            node("p", 0, { type: "epic", match: false }),
            node("one", 1, { worker: "codex a1" }),
            node("two", 1),
            node("three", 1, { worker: "claude b2" }),
        ]);

        expect(grouped.map((entry) => `${entry.depth}:${entry.title}`)).toEqual([
            "0:claude b2",
            "1:three",
            "0:codex a1",
            "1:one",
            `0:${NOBODY}`,
            "1:two",
        ]);
        expect(grouped[1].key).toBe("worker:claude b2>three");
        expect(grouped[0].type).toBe("project");
    });

    test("a drawn span takes both days in either direction", () => {
        expect(drawnSpan(4, 9)).toEqual({ start: 4, len: 6 });
        expect(drawnSpan(9, 4)).toEqual({ start: 4, len: 6 });
        expect(drawnSpan(5, 5)).toEqual({ start: 5, len: 1 });
    });
});

describe("range and scale", () => {
    test("the range starts on a Monday two weeks before the first mark and holds today", () => {
        const today = day("2026-12-07");
        const range = timelineRange([markOf({ start: "2026-12-08", due: "2027-03-30" })], today);

        expect(new Date(range.origin * 86_400_000).getUTCDay()).toBe(1);
        expect(range.origin).toBeLessThanOrEqual(today - 14);
        expect(range.origin + range.days - 1).toBeGreaterThanOrEqual(day("2027-03-30") + 35);
        expect(timelineRange([], today).days).toBeGreaterThanOrEqual(84);
    });

    test("the week zoom labels each Monday and each month", () => {
        const origin = day("2026-11-23");
        const marks = scaleMarks(origin, 21, "week");

        expect(marks.fine.map((entry) => entry.text)).toEqual(["23", "30", "7"]);
        expect(marks.coarse.map((entry) => entry.text)).toEqual(["November 2026", "December"]);
        // December sits over its first Monday (Dec 7), where its strong line is, not between two ticks.
        expect(marks.coarse[1].day).toBe(14);
        expect(marks.weekends).toEqual([5, 12, 19]);
    });
});

describe("drag", () => {
    const bar = { start: 10, len: 5 };

    test("a move keeps the length and stays inside the chart", () => {
        expect(dragSpan(bar, "move", 3.4, 60)).toEqual({ start: 13.4, len: 5 });
        expect(dragSpan(bar, "move", -20, 60)).toEqual({ start: 0, len: 5 });
        expect(dragSpan(bar, "move", 100, 60)).toEqual({ start: 55, len: 5 });
    });

    test("a resize at either end keeps one day at least and leaves the other end", () => {
        expect(dragSpan(bar, "end", -10, 60)).toEqual({ start: 10, len: 1 });
        expect(dragSpan(bar, "start", 10, 60)).toEqual({ start: 14, len: 1 });
        expect(dragSpan(bar, "start", -2, 60)).toEqual({ start: 8, len: 7 });
    });

    test("a landing snaps both edges to whole days, so the far edge does not wander", () => {
        expect(snapSpan({ start: 3.5, len: 4.5 })).toEqual({ start: 4, len: 4 });
        expect(snapSpan({ start: 13.4, len: 5 })).toEqual({ start: 13, len: 5 });
        expect(snapSpan({ start: 7.6, len: 0 })).toEqual({ start: 8, len: 0 });
    });

    test("a bar writes its first and last day; a marker writes only its due day", () => {
        const origin = day("2026-12-07");

        expect(spanDates(origin, { start: 1, len: 5 })).toEqual({ start: "2026-12-08", due: "2026-12-12" });
        expect(spanDates(origin, { start: 15, len: 0 })).toEqual({ due: "2026-12-22" });
        expect(spanLabel(origin, { start: 1, len: 5 })).toBe("Dec 8 to Dec 12, 5 days");
        expect(spanLabel(origin, { start: 15, len: 0 })).toBe("Due Dec 22");
    });
});

describe("datedNodes", () => {
    test("keeps a dated item and the path to it, and drops the rest", () => {
        const at = (ref: string, key: string, extra: Partial<OutlineNode> = {}): OutlineNode =>
            ({ ref, key, depth: key.split(">").length - 1, ...extra }) as OutlineNode;
        const nodes = [
            at("e1", "e1"),
            at("f1", "e1>f1"),
            at("t1", "e1>f1>t1", { due: "2026-12-10" }),
            at("t2", "e1>f1>t2"),
            at("e2", "e2"),
        ];

        expect(datedNodes(nodes).map((node) => node.ref)).toEqual(["e1", "f1", "t1"]);
    });
});

test("the row window is the rows in the frame and an overscan on each side", () => {
    expect(rowWindow(0, 320, 32, 1000, 5)).toEqual({ first: 0, last: 15 });
    expect(rowWindow(3200, 320, 32, 1000, 5)).toEqual({ first: 95, last: 115 });
    expect(rowWindow(999_999, 320, 32, 40, 5)).toEqual({ first: 39, last: 39 });
    expect(rowWindow(0, 320, 32, 0)).toEqual({ first: 0, last: -1 });
    // Before the row height is measured, a first batch is drawn.
    expect(rowWindow(0, 0, 0, 500)).toEqual({ first: 0, last: 59 });
});

describe("round fixes of the timeline model", () => {
    test("a month out of range names no day, and a year below 100 keeps its century", () => {
        expect(dayOf("2026-13-15")).toBeUndefined();
        expect(isoOf(dayOf("0099-03-01") ?? 0)).toBe("0099-03-01");
    });

    test("the scale of a plan of centuries is made for the view only", () => {
        const marks = scaleMarks(day("2026-11-23"), 3_000_000, "day", scaleWindow(130, 20));

        expect(marks.fine.length).toBeLessThan(400);
        expect(marks.fine.some((entry) => entry.day === 130)).toBe(true);
        expect(marks.coarse[0].day).toBeLessThan(130);
    });
});
