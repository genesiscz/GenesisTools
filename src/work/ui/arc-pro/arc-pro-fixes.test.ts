import { describe, expect, it } from "bun:test";
import { calendarSpan, committedSpan, coverSpan, DAY, ownerIds, parse } from "./blocks/gantt-timeline/gantt-timeline-model";

const task = (id: string, start: string, end: string) => ({ id, name: id, group: "build", start, end });

describe("gantt timeline review fixes", () => {
    it("widens the calendar when controlled dates move past it and never shrinks it", () => {
        const first = calendarSpan([task("a", "2026-03-02", "2026-03-06")], "2026-03-04");
        const later = coverSpan(first, calendarSpan([task("a", "2026-09-07", "2026-09-11")], "2026-03-04"));
        expect(later.origin).toBe(first.origin);
        expect(later.origin + later.days * DAY).toBeGreaterThan(parse("2026-09-11"));
        expect(coverSpan(later, first)).toBe(later);
    });

    it("offers the owners of the plan on screen and keeps a picked one", () => {
        const tasks = [{ ...task("a", "2026-03-02", "2026-03-06"), assignee: "ava-mitchell" as const }];
        expect(ownerIds(tasks, ["emma-collins"])).toEqual(["ava-mitchell", "emma-collins"]);
    });

    it("keeps the due date when the start handle is dragged past it", () => {
        const plan = { start: 10, len: 5 };
        expect(committedSpan("start", { start: 18, len: 0.6 }, plan, false)).toEqual({ start: 14, len: 1 });
        expect(committedSpan("end", { start: 10, len: 7.4 }, plan, false)).toEqual({ start: 10, len: 7 });
    });
});
