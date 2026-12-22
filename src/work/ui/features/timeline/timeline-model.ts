/**
 * The arithmetic of the timeline: days as whole numbers, the rows of an outline with their bar, marker and the quiet
 * range of a parent, the span of days the chart shows, the marks of its time scale, and where a dragged bar lands.
 * Every function is pure, so the layout and the drag are tested without a browser.
 */
import { TIME_DEFAULTS, timeVerdict } from "@app/work/ui/lib/time-tone";
import { OPEN_STATES } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode, Rollup } from "@genesiscz/utils/work/tree";

export const DAY_MS = 86_400_000;

export const TIMELINE_ZOOMS = ["day", "week", "month"] as const;
export type TimelineZoom = (typeof TIMELINE_ZOOMS)[number];

/** Pixels per day at each zoom, the values of Arc's gantt. */
export const ZOOM_SCALE: Record<TimelineZoom, number> = { day: 34, week: 15, month: 5 };

const DATE_SHAPE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A YYYY-MM-DD string as a day number (whole days since 1970-01-01, UTC). Undefined for anything that is not a day. */
export function dayOf(iso: string | undefined): number | undefined {
    const match = iso === undefined ? null : DATE_SHAPE.exec(iso);

    if (match === null) {
        return undefined;
    }

    // Date.UTC reads a year below 100 as 19xx; setUTCFullYear keeps it.
    const time = new Date(0).setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));

    // 2026-02-31 and 2026-13-15 roll over into another month; such a string names no day.
    if (new Date(time).toISOString().slice(0, 10) !== iso) {
        return undefined;
    }

    return Math.round(time / DAY_MS);
}

export function isoOf(day: number): string {
    return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** Today in the browser's own time zone, as a day number. */
export function localToday(now: Date = new Date()): number {
    return Math.round(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / DAY_MS);
}

function weekday(day: number): number {
    return new Date(day * DAY_MS).getUTCDay();
}

function mondayOnOrBefore(day: number): number {
    return day - ((weekday(day) + 6) % 7);
}

/** What a row draws in the chart: a bar from its start to its due day, a marker on its due day, or nothing. */
export type TimelineMark =
    /** `derived`: an epic without dates of its own, drawn over the span of the items below (the deriveEpicDates setting). */
    | { kind: "bar"; start: number; end: number; derived?: true }
    /** `both`: a milestone, whose start and due are the same day, so a move writes both. */
    | { kind: "marker"; day: number; both?: true }
    | { kind: "none" };

export interface DayRange {
    /** First day, inclusive. */
    start: number;
    /** Last day, inclusive. */
    end: number;
}

export interface TimelineRow {
    node: OutlineNode;
    /** Depth below the shallowest node, so the indentation starts at zero. */
    indent: number;
    mark: TimelineMark;
    /** The days that the dated items below it cover, when there is one. */
    span?: DayRange;
    /** Share of the items below that are done, or 1 for a done item with nothing below. */
    done: number;
    /** Nodes hang below it in this outline. */
    parent: boolean;
    collapsed: boolean;
    /** Open, with a due day before today. */
    late: boolean;
    /** Why its dates do not fit its parent or a blocker, when they do not. */
    conflict?: string;
}

export interface RowOptions {
    /** The day that decides what is late. */
    today?: number;
    /** A parent without dates of its own takes the span of the dated items below it. */
    derive?: boolean;
    /** Schedule problems by ref, from `scheduleConflicts`. */
    conflicts?: ReadonlyMap<string, string>;
}

/** A "blocks" link: `from` has to end before `to` can start. */
export interface DependencyLink {
    from: string;
    to: string;
}

function isOpen(node: Pick<OutlineNode, "state" | "type">): boolean {
    return node.type !== "project" && OPEN_STATES.includes(node.state);
}

function dayCount(count: number): string {
    return `${count} ${count === 1 ? "day" : "days"}`;
}

/**
 * A bar needs a start and a due day; a due day alone is a marker, and a start on the due day is a milestone marker. A
 * start after the due day still spans both days.
 */
export function markOf(node: Pick<OutlineNode, "start" | "due">): TimelineMark {
    const due = dayOf(node.due);

    if (due === undefined) {
        return { kind: "none" };
    }

    const start = dayOf(node.start);

    if (start === undefined) {
        return { kind: "marker", day: due };
    }

    if (start === due) {
        return { kind: "marker", day: due, both: true };
    }

    return { kind: "bar", start: Math.min(start, due), end: Math.max(start, due) };
}

function rangeOf(mark: TimelineMark): DayRange | undefined {
    if (mark.kind === "bar") {
        return { start: mark.start, end: mark.end };
    }

    if (mark.kind === "marker") {
        return { start: mark.day, end: mark.day };
    }

    return undefined;
}

function doneShare(node: OutlineNode): number {
    const { total, states } = node.rollup;
    const counted = total - (states.dropped ?? 0);

    if (counted <= 0) {
        return node.state === "done" ? 1 : 0;
    }

    return (states.done ?? 0) / counted;
}

/**
 * The rows of a pre-order outline. A parent's span covers every dated node below it, folded or not; the nodes below
 * a folded key are left out.
 */
export function buildRows(
    nodes: readonly OutlineNode[],
    collapsed: ReadonlySet<string>,
    options: RowOptions = {}
): TimelineRow[] {
    // A loop, not a spread: an outline can be longer than the engine's argument limit.
    const base = nodes.reduce((least, node) => Math.min(least, node.depth), nodes[0]?.depth ?? 0);
    const marks = nodes.map((node) => markOf(node));
    const spans: (DayRange | undefined)[] = nodes.map(() => undefined);
    const open: number[] = [];

    for (let index = 0; index < nodes.length; index++) {
        while (open.length > 0 && nodes[open[open.length - 1]].depth >= nodes[index].depth) {
            open.pop();
        }

        const range = rangeOf(marks[index]);

        if (range !== undefined) {
            for (const above of open) {
                const span = spans[above];
                spans[above] =
                    span === undefined
                        ? { ...range }
                        : { start: Math.min(span.start, range.start), end: Math.max(span.end, range.end) };
            }
        }

        open.push(index);
    }

    const rows: TimelineRow[] = [];
    let foldedAt: number | undefined;

    for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];

        if (foldedAt !== undefined && node.depth > foldedAt) {
            continue;
        }

        foldedAt = undefined;
        const parent = index + 1 < nodes.length && nodes[index + 1].depth > node.depth;
        const folded = parent && collapsed.has(node.key);

        if (folded) {
            foldedAt = node.depth;
        }

        const span = spans[index];
        const own = marks[index];
        const derived =
            options.derive === true &&
            parent &&
            own.kind === "none" &&
            node.start === undefined &&
            span !== undefined &&
            node.type !== "project";
        const mark: TimelineMark =
            derived && span !== undefined ? { kind: "bar", start: span.start, end: span.end, derived: true } : own;
        const due = dayOf(node.due);
        const conflict = options.conflicts?.get(node.ref);
        rows.push({
            node,
            indent: node.depth - base,
            mark,
            ...(span !== undefined && !derived ? { span } : {}),
            done: doneShare(node),
            parent,
            collapsed: folded,
            late: options.today !== undefined && due !== undefined && pastDue(node, options.today),
            ...(conflict !== undefined ? { conflict } : {}),
        });
    }

    return rows;
}

/** The nodes that have a day, with the nodes above each, so a dated item keeps its place in the tree. */
export function datedNodes(nodes: readonly OutlineNode[]): OutlineNode[] {
    const keep = new Set<string>();

    for (const node of nodes) {
        if (markOf(node).kind === "none") {
            continue;
        }

        // A key is the refs from the root, joined with ">": each prefix is the key of a node above.
        const refs = node.key.split(">");

        for (let end = 1; end <= refs.length; end += 1) {
            keep.add(refs.slice(0, end).join(">"));
        }
    }

    return nodes.filter((node) => keep.has(node.key));
}

/**
 * The schedule problems of open items (M3-7): an item due after the due day of the nearest dated item above it, and an
 * item that starts before a blocker of it is due. The first problem of an item wins.
 */
export function scheduleConflicts(
    nodes: readonly OutlineNode[],
    links: readonly DependencyLink[] = []
): Map<string, string> {
    const conflicts = new Map<string, string>();
    const above: OutlineNode[] = [];

    for (const node of nodes) {
        while (above.length > 0 && above[above.length - 1].depth >= node.depth) {
            above.pop();
        }

        const due = dayOf(node.due);

        if (due !== undefined && isOpen(node)) {
            for (let index = above.length - 1; index >= 0; index -= 1) {
                const holder = above[index];
                const limit = holder.type === "project" ? undefined : dayOf(holder.due);

                if (limit === undefined) {
                    continue;
                }

                if (due > limit) {
                    conflicts.set(node.ref, `Ends ${dayCount(due - limit)} after its ${holder.type} "${holder.title}"`);
                }

                break;
            }
        }

        above.push(node);
    }

    const byRef = new Map(nodes.map((node) => [node.ref, node]));

    for (const link of links) {
        const blocker = byRef.get(link.from);
        const blocked = byRef.get(link.to);

        if (blocker === undefined || blocked === undefined || conflicts.has(blocked.ref) || !isOpen(blocked)) {
            continue;
        }

        const ends = dayOf(blocker.due);
        const starts = dayOf(blocked.start) ?? dayOf(blocked.due);

        if (ends !== undefined && starts !== undefined && ends > starts) {
            conflicts.set(
                blocked.ref,
                `Starts ${dayLabel(starts)}, before its blocker "${blocker.title}" is due ${dayLabel(ends)}`
            );
        }
    }

    return conflicts;
}

/** The label of the rows of items nobody claimed, when the rows are grouped by worker. */
export const NOBODY = "Nobody";

/**
 * The matching items under one head row per worker (M2-27), the named workers first, then the items nobody claimed. A
 * head is a node of type "project", so it has no bar and opens nothing.
 */
export function groupByWorker(nodes: readonly OutlineNode[]): OutlineNode[] {
    const groups = new Map<string, OutlineNode[]>();

    for (const node of nodes) {
        if (node.type === "project" || !node.match) {
            continue;
        }

        const who = node.worker ?? NOBODY;
        const group = groups.get(who);

        if (group === undefined) {
            groups.set(who, [node]);
        } else {
            group.push(node);
        }
    }

    const names = [...groups.keys()].sort((a, b) => {
        if (a === NOBODY || b === NOBODY) {
            return a === NOBODY ? 1 : -1;
        }

        return a.localeCompare(b);
    });

    return names.flatMap((name) => {
        const members = groups.get(name) ?? [];
        const key = `worker:${name}`;
        const states: Rollup["states"] = {};

        for (const member of members) {
            states[member.state] = (states[member.state] ?? 0) + 1;
        }

        const head: OutlineNode = {
            ref: key,
            key,
            state: "open",
            type: "project",
            title: name,
            project: members[0]?.project ?? "",
            above: null,
            via: "root",
            depth: 0,
            children: members.length,
            rollup: { total: members.length, open: members.filter((member) => isOpen(member)).length, states },
            match: false,
            tags: [],
            updatedTs: members[0]?.updatedTs ?? "",
            createdTs: members[0]?.createdTs ?? "",
            stateSinceTs: members[0]?.stateSinceTs ?? "",
            blockedBy: 0,
            blocks: 0,
            ready: false,
        };

        return [
            head,
            ...members.map((member) => ({
                ...member,
                depth: 1,
                key: `${key}>${member.ref}`,
                above: key,
                via: "parent" as const,
            })),
        ];
    });
}

/** The last day of a mark, undefined for none. */
export function lastDay(mark: TimelineMark): number | undefined {
    return rangeOf(mark)?.end;
}

export function edgeId(link: DependencyLink): string {
    return `${link.from}>${link.to}`;
}

/**
 * The critical path (M3-26) as edge ids: from the blocked item that ends last, back through the blocker of each item
 * that ends last, as long as both ends are dated.
 */
export function criticalPath(ends: ReadonlyMap<string, number>, links: readonly DependencyLink[]): Set<string> {
    const driving = new Map<string, string>();

    for (const link of links) {
        const end = ends.get(link.from);

        if (end === undefined || !ends.has(link.to)) {
            continue;
        }

        const was = driving.get(link.to);

        if (was === undefined || (ends.get(was) ?? Number.NEGATIVE_INFINITY) < end) {
            driving.set(link.to, link.from);
        }
    }

    let last: string | undefined;

    for (const to of driving.keys()) {
        if (last === undefined || (ends.get(to) ?? 0) > (ends.get(last) ?? 0)) {
            last = to;
        }
    }

    const path = new Set<string>();
    const seen = new Set<string>();
    let at = last;

    while (at !== undefined && !seen.has(at)) {
        seen.add(at);
        const from = driving.get(at);

        if (from === undefined) {
            break;
        }

        path.add(edgeId({ from, to: at }));
        at = from;
    }

    return path;
}

export interface TimelineRange {
    /** The day at the left edge, a Monday. */
    origin: number;
    /** How many days the chart is wide. */
    days: number;
}

const LEAD_DAYS = 14;
const TRAIL_DAYS = 35;
const MIN_DAYS = 84;

/**
 * The days the chart shows: every mark and today, two weeks before, five weeks after, and twelve weeks at least. It
 * takes the marks of every node, folded or not, so folding a parent does not move the scale.
 */
export function timelineRange(marks: readonly TimelineMark[], today: number): TimelineRange {
    let first = today;
    let last = today;

    for (const mark of marks) {
        const range = rangeOf(mark);

        if (range !== undefined) {
            first = Math.min(first, range.start);
            last = Math.max(last, range.end);
        }
    }

    const origin = mondayOnOrBefore(first - LEAD_DAYS);
    return { origin, days: Math.max(MIN_DAYS, last + TRAIL_DAYS - origin + 1) };
}

const monthLong = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });
const monthShort = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
const dayShort = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/**
 * Past its due day by the shared verdict of every time (lib/time-tone.ts), so the timeline keeps no late rule of its
 * own: an open item with a due day before today.
 */
function pastDue(node: OutlineNode, today: number): boolean {
    if (node.due === undefined) {
        return false;
    }

    // The verdict counts whole local days from a moment; noon of the day keeps it clear of either edge.
    const now = new Date(`${isoOf(today)}T12:00:00`);
    return (
        timeVerdict({ kind: "due", at: node.due, state: node.state, options: TIME_DEFAULTS, now }).status === "overdue"
    );
}

/** "Dec 8": the short label of a day. */
export function dayLabel(day: number): string {
    return dayShort.format(day * DAY_MS);
}

export interface ScaleMarks {
    /** The upper tier: months, or quarters when zoomed out. */
    coarse: { day: number; text: string }[];
    /** The lower tier: days, Mondays or months. */
    fine: { day: number; text: string; soft: boolean }[];
    lines: { day: number; strong: boolean }[];
    /** The Saturdays; each shades two days. */
    weekends: number[];
}

/** The days around the view that the scale draws, as offsets from the origin; `to` is not included. */
export interface ScaleWindow {
    from: number;
    to: number;
}

const SCALE_CHUNK = 64;

/**
 * The window of the scale for a view that shows `visible` days from `first`: one chunk more on each side, in whole
 * chunks, so a small scroll keeps the same window.
 */
export function scaleWindow(first: number, visible: number): ScaleWindow {
    const from = (Math.floor(first / SCALE_CHUNK) - 1) * SCALE_CHUNK;
    const to = (Math.ceil((first + visible) / SCALE_CHUNK) + 1) * SCALE_CHUNK;
    return { from: Math.max(0, from), to };
}

/**
 * The two tiers of the time scale and the grid lines under it, as Arc's gantt draws them for each zoom. Offsets count
 * from the origin. With a window, only its days are made, so a plan of centuries costs what its view costs.
 */
export function scaleMarks(origin: number, days: number, zoom: TimelineZoom, view?: ScaleWindow): ScaleMarks {
    // A month before the window, so the heading of the month the view starts in is there.
    const start = Math.max(0, Math.min((view?.from ?? 0) - 31, days));
    const end = Math.min(days, view?.to ?? days);
    const calendar = Array.from({ length: Math.max(0, end - start) }, (_, at) => {
        const offset = start + at;
        const date = new Date((origin + offset) * DAY_MS);
        return {
            offset,
            date: date.getUTCDate(),
            weekday: date.getUTCDay(),
            month: date.getUTCMonth(),
            year: date.getUTCFullYear(),
            time: date.getTime(),
        };
    });
    const monthStarts = calendar.filter((entry) => entry.date === 1 || entry.offset === start);
    const top =
        zoom === "month"
            ? monthStarts
                  .filter((entry) => entry.offset === start || entry.month % 3 === 0)
                  .map((entry) => ({ day: entry.offset, text: `Q${Math.floor(entry.month / 3) + 1} ${entry.year}` }))
            : monthStarts.map((entry) => ({
                  // A week tick is a Monday, so a month name sits over its first Monday, where its first strong line is.
                  day: zoom === "week" && entry.offset !== 0 ? entry.offset + ((8 - entry.weekday) % 7) : entry.offset,
                  text: `${monthLong.format(entry.time)}${entry.month === 0 || entry.offset === start ? ` ${entry.year}` : ""}`,
              }));
    // A label that would run into the next one gives way, such as a partial month at the left edge.
    const room = 84 / ZOOM_SCALE[zoom];
    const coarse = top.filter((entry, index) => index + 1 >= top.length || top[index + 1].day - entry.day >= room);
    const fine =
        zoom === "day"
            ? calendar.map((entry) => ({
                  day: entry.offset,
                  text: String(entry.date),
                  soft: entry.weekday === 0 || entry.weekday === 6,
              }))
            : zoom === "week"
              ? calendar
                    .filter((entry) => entry.weekday === 1)
                    .map((entry) => ({ day: entry.offset, text: String(entry.date), soft: false }))
              : monthStarts
                    .filter((entry) => entry.date === 1)
                    .map((entry) => ({ day: entry.offset, text: monthShort.format(entry.time), soft: false }));
    const lines =
        zoom === "day"
            ? calendar.map((entry) => ({ day: entry.offset, strong: entry.weekday === 1 }))
            : zoom === "week"
              ? calendar
                    .filter((entry) => entry.weekday === 1)
                    .map((entry) => ({ day: entry.offset, strong: entry.date <= 7 }))
              : calendar
                    .filter((entry) => entry.weekday === 1 || entry.date === 1)
                    .map((entry) => ({ day: entry.offset, strong: entry.date === 1 }));
    const weekends =
        zoom === "month" ? [] : calendar.filter((entry) => entry.weekday === 6).map((entry) => entry.offset);

    return { coarse, fine, lines, weekends };
}

export type DragMode = "move" | "start" | "end";

/** A bar's place as offsets from the origin. `len` is in days, 0 for a marker. */
export interface DaySpan {
    start: number;
    len: number;
}

/** Where a bar is while it is dragged by `delta` days (a fraction): inside the chart, and one day long at least. */
export function dragSpan(from: DaySpan, mode: DragMode, delta: number, days: number): DaySpan {
    if (from.len === 0 || mode === "move") {
        const width = Math.max(1, from.len);
        return { start: Math.min(Math.max(from.start + delta, 0), days - width), len: from.len };
    }

    if (mode === "end") {
        return { start: from.start, len: Math.min(Math.max(from.len + delta, 1), days - from.start) };
    }

    const end = from.start + from.len;
    const start = Math.min(Math.max(from.start + delta, 0), end - 1);
    return { start, len: end - start };
}

/** The whole days a dragged bar lands on: each edge goes to the nearest day boundary. */
export function snapSpan(span: DaySpan): DaySpan {
    const start = Math.round(span.start);

    if (span.len === 0) {
        return { start, len: 0 };
    }

    return { start, len: Math.max(1, Math.round(span.start + span.len) - start) };
}

export interface PlanDates {
    start?: string;
    due: string;
}

/** The dates that a bar at this span writes. A marker writes only its due day; a milestone (`both`) writes it as both. */
export function spanDates(origin: number, span: DaySpan, both = false): PlanDates {
    if (span.len === 0) {
        const day = isoOf(origin + span.start);
        return both ? { start: day, due: day } : { due: day };
    }

    return { start: isoOf(origin + span.start), due: isoOf(origin + span.start + span.len - 1) };
}

/** The span of a row's mark, as offsets from the origin; undefined for a row without one. */
export function markSpan(mark: TimelineMark, origin: number): DaySpan | undefined {
    if (mark.kind === "bar") {
        return { start: mark.start - origin, len: mark.end - mark.start + 1 };
    }

    if (mark.kind === "marker") {
        return { start: mark.day - origin, len: 0 };
    }

    return undefined;
}

/** The span a pointer draws from one day to another on an undated row: both days included, in either direction. */
export function drawnSpan(from: number, to: number): DaySpan {
    return { start: Math.min(from, to), len: Math.abs(to - from) + 1 };
}

/** "Dec 8 to Dec 12, 5 days", "Due Dec 22" for a marker, "On Dec 22" for a milestone. */
export function spanLabel(origin: number, span: DaySpan, both = false): string {
    if (span.len === 0) {
        return `${both ? "On" : "Due"} ${dayLabel(origin + span.start)}`;
    }

    const first = dayLabel(origin + span.start);

    if (span.len === 1) {
        return `${first}, 1 day`;
    }

    return `${first} to ${dayLabel(origin + span.start + span.len - 1)}, ${span.len} days`;
}

/** The rows a view draws, by index; `last` is inclusive and -1 when there is no row. */
export interface RowWindow {
    first: number;
    last: number;
}

/** How many rows are drawn before the row height is measured. */
const UNMEASURED_ROWS = 60;

/** The rows inside a frame of `viewHeight` scrolled to `scrollTop`, with `overscan` rows on each side. */
export function rowWindow(
    scrollTop: number,
    viewHeight: number,
    rowHeight: number,
    count: number,
    overscan = 12
): RowWindow {
    if (count === 0) {
        return { first: 0, last: -1 };
    }

    if (rowHeight <= 0) {
        return { first: 0, last: Math.min(count, UNMEASURED_ROWS) - 1 };
    }

    const last = Math.min(count - 1, Math.ceil((scrollTop + viewHeight) / rowHeight) + overscan);
    const first = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
    return { first: Math.min(first, last), last };
}
