/**
 * The calendar by due day (M2-16): a month of Monday-first weeks or one week, each day with the items due on it, the
 * start of a span, and in the week view every day a span covers. Overdue and unscheduled open items sit beside it.
 * "Show by" (round 4) puts each item on another day instead: its start, or the day it was created, changed or closed.
 */
import { workerFace } from "@app/work/ui/components/worker-face";
import type { WorkInput } from "@app/work/ui/lib/api";
import type { CalendarDayKind, CalendarListSort } from "@app/work/ui/lib/calendar";
import { blockersOf, outlineParams } from "@app/work/ui/lib/outline";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { type ItemState, type ItemType, OPEN_STATES } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { addDays, dayRange, isDay, localDay, monthOf, shortDay, WEEKDAY_LABELS, weekdayOf, weekOf } from "./days";

export const CALENDAR_MODES = ["month", "week"] as const;
export type CalendarMode = (typeof CALENDAR_MODES)[number];

/** "day": the item's one card when the calendar shows items by a day other than the due day. */
export type EntryRole = "due" | "start" | "span" | "day";

export interface CalendarEntry {
    node: OutlineNode;
    role: EntryRole;
}

const OPEN: ReadonlySet<string> = new Set(OPEN_STATES);

export function isOpenNode(node: Pick<OutlineNode, "state">): boolean {
    return OPEN.has(node.state);
}

/** The items of an outline read: the project rows of a read across projects are not items. */
export function itemNodes(nodes: readonly OutlineNode[]): OutlineNode[] {
    return nodes.filter((node) => node.type !== "project");
}

/** The Monday-first weeks that hold every day of the month. */
export function monthWeeks(month: string): string[][] {
    const first = `${month}-01`;
    const weeks: string[][] = [];

    for (let monday = weekOf(first); monthOf(monday) <= month || weeks.length === 0; monday = addDays(monday, 7)) {
        if (monthOf(monday) > month) {
            break;
        }

        weeks.push(dayRange(monday, addDays(monday, 6)));
    }

    return weeks;
}

export function weekDays(day: string): string[] {
    const monday = weekOf(day);
    return dayRange(monday, addDays(monday, 6));
}

const ROLE_ORDER: Record<EntryRole, number> = { due: 0, day: 0, start: 1, span: 2 };

/**
 * The entries of each shown day. An item is due on its due day; an item with an earlier start also starts on its
 * start day, and the week view marks each day between as part of its span.
 */
export function entriesByDay(
    nodes: readonly OutlineNode[],
    days: readonly string[],
    mode: CalendarMode
): Map<string, CalendarEntry[]> {
    const shown = new Set(days);
    const out = new Map<string, CalendarEntry[]>(days.map((day) => [day, []]));
    const add = (day: string, entry: CalendarEntry) => {
        if (shown.has(day)) {
            out.get(day)?.push(entry);
        }
    };

    for (const node of itemNodes(nodes)) {
        const due = isDay(node.due) ? node.due : undefined;
        const start = isDay(node.start) ? node.start : undefined;

        if (due !== undefined) {
            add(due, { node, role: "due" });
        }

        if (start === undefined || (due !== undefined && start >= due)) {
            continue;
        }

        add(start, { node, role: "start" });

        if (mode === "week" && due !== undefined) {
            for (const day of days) {
                if (day > start && day < due) {
                    add(day, { node, role: "span" });
                }
            }
        }
    }

    for (const list of out.values()) {
        list.sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.node.title.localeCompare(b.node.title));
    }

    return out;
}

/** Open items whose due day has passed, the oldest first. */
export function overdueNodes(nodes: readonly OutlineNode[], today: string): OutlineNode[] {
    return itemNodes(nodes)
        .filter((node) => isOpenNode(node) && isDay(node.due) && node.due < today)
        .sort((a, b) => (a.due ?? "").localeCompare(b.due ?? ""));
}

/** Open items with no due day: the ones a drag onto a day plans. */
export function unscheduledNodes(nodes: readonly OutlineNode[]): OutlineNode[] {
    return itemNodes(nodes).filter((node) => isOpenNode(node) && !isDay(node.due));
}

/** A card's drag onto a day carries its ref under this type. */
export const CALENDAR_DRAG_TYPE = "application/x-work-ref";

/** A day a person plans: a drop on a cell sets it, and the list beside the calendar holds the items without it. */
export type PlannedDay = "due" | "start";

/** The list beside the calendar shows this many rows at first, and this many more with each "Show more". */
export const LIST_STEP = 50;
const LIST_FIELDS = ["ref", "state", "type", "title", "project", "updated"];

export interface UnplannedQuery {
    day: PlannedDay;
    /** One project; absent: every project, or only the ones `filters.projects` names. */
    project?: string;
    /** The words of the search field (`q`) and the picked filters. */
    filters: WorkSearch;
    sort: CalendarListSort;
    limit: number;
}

/** The filters the list read takes: "none" (no severity yet) is not a store severity, so it leaves the filter. */
export function listableFilters(filters: WorkSearch): WorkSearch {
    const severity = filters.severity?.filter((value) => value !== "none");
    return { ...filters, severity: severity === undefined || severity.length === 0 ? undefined : severity };
}

/**
 * The read of the list beside the calendar: the open items without the day (or the picked states), matching the words
 * and the filters, in the picked order, at most `limit` rows. The store bounds the rows, so a project with 1,200
 * unplanned items puts one page of them on the screen.
 */
export function unplannedParams(query: UnplannedQuery): WorkInput<"list"> {
    const {
        project: _scope,
        root: _root,
        closed: _closed,
        ...filters
    } = outlineParams("", listableFilters(query.filters));
    const projects = query.project === undefined ? (query.filters.projects ?? []) : [];

    return {
        ...(query.project === undefined ? {} : { project: query.project }),
        ...(projects.length === 0 ? {} : { projects }),
        ...filters,
        state: filters.state ?? [...OPEN_STATES],
        ...(query.day === "due" ? { due: "none" as const } : { start: "none" as const }),
        order: query.sort,
        limit: query.limit,
        fields: LIST_FIELDS,
    };
}

/**
 * The same filters for the count (w_5spr2xrb): the store counts them without the rows, so the total is true at any
 * size. The page, the order and the columns stay out, so one count serves every page and every sort.
 */
export function unplannedCountParams(params: WorkInput<"list">): WorkInput<"count"> {
    const { fields: _fields, limit: _limit, after: _after, order: _order, ...filters } = params;
    return filters;
}

export interface UnplannedCount {
    /** How many items match; absent while the count read runs. */
    count?: number;
    /** More match than the page shows. */
    more: boolean;
}

/** How many match: the page itself when it came back shorter than asked, else the count read. */
export function unplannedCount({
    page,
    limit,
    counted,
}: {
    page: number;
    limit: number;
    counted: number | undefined;
}): UnplannedCount {
    if (page < limit) {
        return { count: page, more: false };
    }

    if (counted === undefined) {
        return { more: true };
    }

    return { count: counted, more: counted > page };
}

/** "203", or "12 of 203" when a search or a filter narrows the list and the whole count is known (V-15). */
export function listCountWords({ matching, all }: { matching: string; all: number | undefined }): string {
    return all === undefined ? matching : `${matching} of ${all}`;
}

/** The count as the heading says it: "1220", or "50+" while the count read runs. */
export function countWords(count: UnplannedCount, page: number): string {
    return count.count === undefined ? `${page}+` : String(count.count);
}

export interface UnplannedRow {
    ref: string;
    title: string;
    project?: string;
    type?: ItemType;
    state?: ItemState;
    /** What the item does that day when it is not the lens's own day ("starts"); a row of a day's list only. */
    note?: string;
}

/** The rows of the list read that carry a ref and a title. */
export function unplannedRows(rows: readonly Partial<UnplannedRow>[]): UnplannedRow[] {
    return rows.flatMap(({ ref, title, project, type, state }) =>
        ref === undefined || title === undefined ? [] : [{ ref, title, project, type, state }]
    );
}

/** The days a person plans: a drop on a cell sets one, and the list beside the calendar holds the items without it. */
export function isPlannedDay(kind: CalendarDayKind): kind is PlannedDay {
    return kind === "due" || kind === "start";
}

/** The local day of a store time (ISO, in UTC), so "created today" means today where the reader is. */
export function localDayOf(ts: string): string | undefined {
    const time = Date.parse(ts);
    return Number.isNaN(time) ? undefined : localDay(new Date(time));
}

interface DayKind {
    /** The day an item sits on; undefined: it has no day of this kind. */
    dayOf: (node: OutlineNode) => string | undefined;
    /** What a cell holds, as the line over the calendar says it. */
    meaning: (closedShown: boolean) => string;
    /** Why a drop does nothing: the day is a fact, not a plan. Absent for a planned day. */
    refusal?: string;
}

function which(closedShown: boolean): string {
    return closedShown ? "Items" : "Open items";
}

const NO_PLAN = 'Show by "Day it is due" or "Day it starts" to plan with a drag.';

const DAY_KINDS: Record<CalendarDayKind, DayKind> = {
    due: {
        dayOf: (node) => (isDay(node.due) ? node.due : undefined),
        meaning: (closedShown) => `${which(closedShown)} on the day each is due, and on the day a longer one starts`,
    },
    start: {
        dayOf: (node) => (isDay(node.start) ? node.start : undefined),
        meaning: (closedShown) => `${which(closedShown)} on the day each starts`,
    },
    created: {
        dayOf: (node) => localDayOf(node.createdTs),
        meaning: (closedShown) => `${which(closedShown)} on the day each was created`,
        refusal: `The day an item was created cannot change. ${NO_PLAN}`,
    },
    changed: {
        dayOf: (node) => localDayOf(node.updatedTs),
        meaning: (closedShown) => `${which(closedShown)} on the day each last changed`,
        refusal: `The day an item last changed cannot be set. ${NO_PLAN}`,
    },
    closed: {
        // A closed item entered its state when it closed.
        dayOf: (node) => (isOpenNode(node) ? undefined : localDayOf(node.stateSinceTs)),
        meaning: () => "Done and dropped items on the day each was closed",
        refusal: `The day an item was closed cannot change. ${NO_PLAN}`,
    },
};

export function dayOf(node: OutlineNode, kind: CalendarDayKind): string | undefined {
    return DAY_KINDS[kind].dayOf(node);
}

/** The line over the calendar: what a cell holds ("Open items on the day each was created"). */
export function showByMeaning(kind: CalendarDayKind, closedShown: boolean): string {
    return DAY_KINDS[kind].meaning(closedShown);
}

/** The words a refused drag shows; undefined for a planned day, which takes the drop. */
export function dropRefusal(kind: CalendarDayKind): string | undefined {
    return DAY_KINDS[kind].refusal;
}

/** Whether the read holds closed items: the closed kind shows only them, the others follow the checkbox. */
export function readsClosed(kind: CalendarDayKind, closed: boolean): boolean {
    return kind === "closed" || closed;
}

/**
 * The entries of each shown day for any kind. The due day keeps its starts and, in the week, its spans; every other
 * kind puts one card on the item's day.
 */
export function entriesByKind({
    nodes,
    days,
    mode,
    kind,
}: {
    nodes: readonly OutlineNode[];
    days: readonly string[];
    mode: CalendarMode;
    kind: CalendarDayKind;
}): Map<string, CalendarEntry[]> {
    if (kind === "due") {
        return entriesByDay(nodes, days, mode);
    }

    const shown = new Set(days);
    const out = new Map<string, CalendarEntry[]>(days.map((day) => [day, []]));

    for (const node of itemNodes(nodes)) {
        const day = dayOf(node, kind);

        if (day !== undefined && shown.has(day)) {
            out.get(day)?.push({ node, role: "day" });
        }
    }

    for (const list of out.values()) {
        list.sort((a, b) => a.node.title.localeCompare(b.node.title));
    }

    return out;
}

/** The day as a list heading says it: "Mon 15 Dec". */
export function dayWords(day: string): string {
    return `${WEEKDAY_LABELS[weekdayOf(day)]} ${shortDay(day)}`;
}

/** What an item does on a day of the due lens when that is not its due day. */
const ROLE_NOTE: Partial<Record<EntryRole, string>> = { start: "starts", span: "under way" };

/**
 * One day's entries under a lens (V-08): what its cell counts, each item once, so the list that "N more" opens holds the
 * same set as the cell.
 */
export function dayEntries({
    nodes,
    day,
    mode,
    kind,
}: {
    nodes: readonly OutlineNode[];
    day: string;
    mode: CalendarMode;
    kind: CalendarDayKind;
}): CalendarEntry[] {
    return entriesByKind({ nodes, days: [day], mode, kind }).get(day) ?? [];
}

/**
 * Whether the last worker is one of the wanted ones, by the store's rule: "none" is nobody, a session id that session,
 * and "me" the owner, who has no session (the dashboard is the owner), so every item an owner worked last.
 */
function workedBy(node: OutlineNode, wanted: readonly string[]): boolean {
    return wanted.some((value) =>
        value === "none"
            ? node.worker === undefined
            : value === "me"
              ? node.worker !== undefined && workerFace(node.worker, null).kind === "owner"
              : node.worker === value
    );
}

/**
 * Whether an item passes the list's filters, by the same rules the store reads them, so a day's list holds the rows
 * the list view gives for the same filter: any of the states, types and severities ("none": no severity), any tag (all
 * with `tagMode=all`), none of the excluded tags, the worker ("me": the owner), the projects, blocked and ready (the
 * store's own flag). Every key of the list's filters (CALENDAR_LIST_KEYS) has a rule here.
 */
function passes(node: OutlineNode, filters: WorkSearch): boolean {
    const tags = new Set(node.tags.map((tag) => tag.toLowerCase()));
    const has = (tag: string) => tags.has(tag.toLowerCase());
    const workers = filters.worker;
    return (
        (filters.state === undefined || filters.state.includes(node.state)) &&
        (filters.type === undefined || (node.type !== "project" && filters.type.includes(node.type))) &&
        (filters.severity === undefined || filters.severity.includes(node.severity ?? "none")) &&
        (filters.tag === undefined || (filters.tagMode === "all" ? filters.tag.every(has) : filters.tag.some(has))) &&
        (filters.notTag === undefined || !filters.notTag.some(has)) &&
        (workers === undefined || workers.length === 0 || workedBy(node, workers)) &&
        (filters.projects === undefined || filters.projects.includes(node.project)) &&
        (filters.blocked === undefined || blockersOf(node) > 0 === filters.blocked) &&
        (filters.ready !== true || node.ready)
    );
}

/** A day's rows: the entries the words of the search and the filters keep, in the list's order. */
export function dayRows(
    entries: readonly CalendarEntry[],
    filters: WorkSearch,
    sort: CalendarListSort
): UnplannedRow[] {
    const words = (filters.q ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter((word) => word.length > 0);
    const kept = entries.filter(({ node }) => {
        const text = `${node.title} ${node.ref}`.toLowerCase();
        return words.every((word) => text.includes(word)) && passes(node, filters);
    });
    // The last change first, or the oldest first: the two orders of the list of items without a day.
    const sorted =
        sort === "updated"
            ? [...kept].sort((a, b) => b.node.updatedTs.localeCompare(a.node.updatedTs))
            : [...kept].sort((a, b) => a.node.createdTs.localeCompare(b.node.createdTs));

    return sorted.map(({ node, role }) => ({
        ref: node.ref,
        title: node.title,
        project: node.project,
        type: node.type === "project" ? undefined : node.type,
        state: node.state,
        note: ROLE_NOTE[role],
    }));
}

/** The heading of a day's list, by the lens: "Created on Mon 15 Dec". */
const DAY_LIST_WORDS: Record<CalendarDayKind, string> = {
    due: "Due or starting on",
    start: "Starting on",
    created: "Created on",
    changed: "Last changed on",
    closed: "Closed on",
};

export function dayListHeading(kind: CalendarDayKind, day: string): string {
    return `${DAY_LIST_WORDS[kind]} ${dayWords(day)}`;
}

/** A day holds a crowd when it has at least this many entries and at least half of the items shown. */
const CROWD_LEAST = 12;

export interface CrowdedDay {
    day: string;
    /** The entries of that day. */
    count: number;
    /** The items on every shown day, each once. */
    total: number;
}

/**
 * The day that holds most of what the calendar shows (V-08): many items made in one go, or changed by one sweep, land
 * on one day, and the month then reads as one pile. The line over the days says so and offers that day as a list.
 */
export function crowdedDay(entries: ReadonlyMap<string, readonly CalendarEntry[]>): CrowdedDay | undefined {
    const refs = new Set<string>();
    let top: { day: string; count: number } | undefined;

    for (const [day, list] of entries) {
        for (const entry of list) {
            refs.add(entry.node.ref);
        }

        if (top === undefined || list.length > top.count) {
            top = { day, count: list.length };
        }
    }

    if (top === undefined || top.count < CROWD_LEAST || top.count * 2 < refs.size) {
        return undefined;
    }

    return { ...top, total: refs.size };
}

const CROWD_VERB: Record<CalendarDayKind, string> = {
    due: "are due or start on",
    start: "start on",
    created: "were created on",
    changed: "last changed on",
    closed: "were closed on",
};

/**
 * The line's words for a crowded day, naming the items it counts (Y-11): "148 of the 152 items of this month were
 * created on Mon 15 Dec, so that one day holds most of them", and "All 178 items of this month …" when it is all.
 */
export function crowdWords(kind: CalendarDayKind, crowd: CrowdedDay, mode: CalendarMode): string {
    const shown = `items of this ${mode}`;

    if (crowd.count >= crowd.total) {
        return `All ${crowd.total} ${shown} ${CROWD_VERB[kind]} ${dayWords(crowd.day)}.`;
    }

    return `${crowd.count} of the ${crowd.total} ${shown} ${CROWD_VERB[kind]} ${dayWords(crowd.day)}, so that one day holds most of them.`;
}
