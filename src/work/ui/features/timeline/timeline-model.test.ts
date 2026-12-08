import { describe, expect, test } from "bun:test";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import {
    buildRows,
    datedNodes,
    dayOf,
    dragSpan,
    isoOf,
    markOf,
    rowWindow,
    scaleMarks,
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

    test("a folded parent hides the nodes below it and keeps its span", () => {
        const rows = buildRows(nodes, new Set(["data"]));

        expect(rows.map((row) => row.node.ref)).toEqual(["epic", "data", "notes", "loose"]);
        expect(rows[1].collapsed).toBe(true);
        expect(rows[1].span).toEqual({ start: day("2026-12-08"), end: day("2026-12-18") });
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
