/**
 * The filter of the workspace as plain data: the chips the bar shows for a search, the patch each control sends, the
 * due presets, the saved views and the rows of the key sheet. Every function is pure, so the bar, the palette and
 * their tests read one set of rules.
 */
import { workerText } from "@app/work/ui/components/worker-face";
import { parseWorkUrl, stringifyWorkUrl } from "@app/work/ui/features/filters/url";
import { dayKey as dayString, formatDate } from "@app/work/ui/lib/dates";
import { WORK_KEYS, type WorkKeySpec } from "@app/work/ui/lib/keys";
import type { LabelKind } from "@app/work/ui/lib/labels";
import { assignedTo, assigneeText, blockersOf, waitsFor } from "@app/work/ui/lib/outline";
import {
    parseWorkSearch,
    patchWorkSearch,
    SEVERITY_FILTERS,
    type SeverityFilter,
    type WorkSearch,
} from "@app/work/ui/lib/search";
import type { SavedView } from "@app/work/ui/lib/settings";
import { severityFace, stateFace, typeFace } from "@app/work/ui/lib/vocab";
import { SafeJSON } from "@genesiscz/utils/json";
import { ITEM_STATES, ITEM_TYPES, OPEN_STATES } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";

const DAY_MS = 86_400_000;

import { z } from "zod/mini";

/** The keys of the search that narrow the rows. */
export const FILTER_KEYS = [
    "state",
    "type",
    "severity",
    "tag",
    "tagMode",
    "notTag",
    "worker",
    "createdBy",
    "for",
    "waiting",
    "assignee",
    "about",
    "snoozed",
    "waitingDays",
    "under",
    "q",
    "closed",
    "ready",
    "blocked",
    "dueFrom",
    "dueTo",
] as const satisfies readonly (keyof WorkSearch)[];

/** The keys that shape the rows without narrowing them. A saved view keeps them; `item` (the open detail) it never keeps. */
export const SHAPE_KEYS = ["view", "group", "lanes", "sort"] as const satisfies readonly (keyof WorkSearch)[];

export type FilterChipId =
    | "state"
    | "type"
    | "severity"
    | "tag"
    | "notTag"
    | "worker"
    | "createdBy"
    | "for"
    | "waiting"
    | "assignee"
    | "about"
    | "snoozed"
    | "waitingDays"
    | "under"
    | "due"
    | "closed"
    | "ready"
    | "blocked";

/** One value of a chip as it is drawn: a type, a severity or a project as its label; any other value as words. */
export type FilterValueFace = { kind: LabelKind; value: string } | { words: string };

export interface FilterChipData {
    id: FilterChipId;
    label: string;
    /** The value in words: the chip's accessible name, a tooltip, a saved view's summary. */
    value: string;
    /** The values as labels (w_r87d4sl5), drawn by `FilterValue`. */
    faces?: FilterValueFace[];
}

const CHIP_KEYS: Record<FilterChipId, readonly (keyof WorkSearch)[]> = {
    state: ["state"],
    type: ["type"],
    severity: ["severity"],
    tag: ["tag", "tagMode"],
    notTag: ["notTag"],
    worker: ["worker"],
    createdBy: ["createdBy"],
    for: ["for"],
    waiting: ["waiting"],
    assignee: ["assignee"],
    about: ["about"],
    snoozed: ["snoozed"],
    waitingDays: ["waitingDays"],
    under: ["under"],
    due: ["dueFrom", "dueTo"],
    closed: ["closed"],
    ready: ["ready"],
    blocked: ["blocked"],
};

function cleared(keys: readonly (keyof WorkSearch)[]): Partial<WorkSearch> {
    const patch: Partial<WorkSearch> = {};

    for (const key of keys) {
        patch[key] = undefined;
    }

    return patch;
}

export function workerLabel(worker: string): string {
    if (worker === "me") {
        return "Me";
    }

    return worker === "none" ? "Nobody" : workerText(worker);
}

/** A severity of the filter in words; "none" is the items nobody judged. */
export function severityLabel(value: SeverityFilter): string {
    return value === "none" ? "Not judged" : (severityFace(value)?.label ?? value);
}

/** A day of the URL (YYYY-MM-DD) as the local midnight of that day. */
export function dayDate(day: string): Date {
    const [year, month, date] = day.split("-").map(Number);
    return new Date(year, month - 1, date);
}

/** The local day of a date, as the URL writes it: the dashboard's one day key (lib/dates.ts). */
export { dayString };

export function dueLabel(from: string | undefined, to: string | undefined): string {
    // The app's one day format ("Dec 18", with the year when it is another year).
    const show = (day: string) => formatDate(day, "day");

    if (from !== undefined && to !== undefined) {
        return from === to ? show(from) : `${show(from)} to ${show(to)}`;
    }

    if (from !== undefined) {
        return `From ${show(from)}`;
    }

    return to === undefined ? "Any day" : `Until ${show(to)}`;
}

/** One chip per narrowing key of the search, in the order of the add menu. The text query has its own field. */
export function filterChips(search: WorkSearch, names: { under?: string } = {}): FilterChipData[] {
    const chips: FilterChipData[] = [];

    if (search.state !== undefined) {
        chips.push({
            id: "state",
            label: "State",
            value: search.state.map((state) => stateFace(state).label).join(", "),
        });
    }

    if (search.type !== undefined) {
        chips.push({
            id: "type",
            label: "Type",
            value: search.type.map((type) => typeFace(type).label).join(", "),
            faces: search.type.map((type) => ({ kind: "type", value: type })),
        });
    }

    if (search.severity !== undefined) {
        chips.push({
            id: "severity",
            label: "Severity",
            value: search.severity.map(severityLabel).join(", "),
            // "Not judged" is no severity, so it has no label.
            faces: search.severity.map((value) =>
                value === "none" ? { words: severityLabel(value) } : { kind: "severity", value }
            ),
        });
    }

    if (search.tag !== undefined) {
        const all = search.tagMode === "all" && search.tag.length > 1;
        chips.push({ id: "tag", label: all ? "Tags" : "Tag", value: search.tag.join(all ? " and " : " or ") });
    }

    if (search.notTag !== undefined) {
        chips.push({ id: "notTag", label: "Not tag", value: search.notTag.join(", ") });
    }

    if (search.worker !== undefined) {
        chips.push({ id: "worker", label: "Worker", value: search.worker.map(workerLabel).join(", ") });
    }

    if (search.createdBy !== undefined) {
        chips.push({ id: "createdBy", label: "Created by", value: search.createdBy.map(creatorLabel).join(", ") });
    }

    if (search.for !== undefined) {
        chips.push({ id: "for", label: "For", value: search.for });
    }

    if (search.waiting !== undefined) {
        chips.push({ id: "waiting", label: "Waiting for", value: search.waiting.map(waitingLabel).join(", ") });
    }

    if (search.waitingDays !== undefined) {
        chips.push({ id: "waitingDays", label: "Waiting at least", value: waitDaysLabel(search.waitingDays) });
    }

    if (search.assignee !== undefined) {
        chips.push({ id: "assignee", label: "Assigned to", value: search.assignee.map(assigneeLabel).join(", ") });
    }

    if (search.about !== undefined) {
        chips.push({ id: "about", label: "About", value: search.about.join(", ") });
    }

    if (search.under !== undefined) {
        chips.push({ id: "under", label: "Parent", value: names.under ?? search.under });
    }

    if (search.dueFrom !== undefined || search.dueTo !== undefined) {
        chips.push({ id: "due", label: "Due", value: dueLabel(search.dueFrom, search.dueTo) });
    }

    if (search.closed === true) {
        chips.push({ id: "closed", label: "Closed items", value: "Shown" });
    }

    if (search.ready === true) {
        chips.push({ id: "ready", label: "Ready to start", value: "Open, unclaimed, not blocked" });
    }

    if (search.blocked !== undefined) {
        chips.push({ id: "blocked", label: "Blocked", value: search.blocked ? "Yes" : "No" });
    }

    if (search.snoozed !== undefined) {
        chips.push({
            id: "snoozed",
            label: "Snoozed items",
            value: search.snoozed === "only" ? "Only these" : "Shown",
        });
    }

    return chips;
}

/** The words of a creator value: me, an owner, an agent, or a session id as it is. */
export function creatorLabel(value: string): string {
    return value === "me" ? "Me" : value === "owner" ? "An owner" : value === "agent" ? "An agent" : value;
}

/** The words of a waiting filter value: anyone, not waiting, or the who as it was typed. */
export function waitingLabel(value: string): string {
    const word = value.toLowerCase();
    return word === "any" ? "Anyone" : word === "none" ? "Not waiting" : value;
}

/** An assignee value of the filter in words: me, anyone, nobody, or the name as it is. */
export function assigneeLabel(value: string): string {
    const word = value.toLowerCase();
    return word === "me" ? "Me" : word === "any" ? "Anyone" : word === "none" ? "Nobody" : assigneeText(value);
}

/** The ages a wait filter offers, in days. */
export const WAIT_DAY_OPTIONS = [3, 7, 14, 30] as const;

/** How old a wait is at least, in words: "A week" for 7. */
export function waitDaysLabel(days: number): string {
    return days === 7 ? "A week" : days === 14 ? "Two weeks" : days === 1 ? "A day" : `${days} days`;
}

export function isFilterChipId(id: string): id is FilterChipId {
    return Object.hasOwn(CHIP_KEYS, id);
}

/** The patch that takes one chip out of the URL. */
export function chipRemoval(id: FilterChipId): Partial<WorkSearch> {
    return cleared(CHIP_KEYS[id]);
}

/** The patch of "Clear all": every chip goes. The text query stays, since its field has its own clear button. */
export function clearChips(): Partial<WorkSearch> {
    return cleared(Object.values(CHIP_KEYS).flat());
}

/** A list with the value added, or taken out when it was there. An empty list is no filter. */
export function toggleIn<T extends string>(list: readonly T[] | undefined, value: T): T[] | undefined {
    const next = list?.includes(value) ? list.filter((entry) => entry !== value) : [...(list ?? []), value];
    return next.length === 0 ? undefined : next;
}

export const DUE_PRESETS = [
    { id: "overdue", label: "Overdue" },
    { id: "today", label: "Today" },
    { id: "this-week", label: "This week" },
    { id: "next-week", label: "Next week" },
    { id: "this-month", label: "This month" },
] as const;

export type DuePresetId = (typeof DUE_PRESETS)[number]["id"];

function addDays(date: Date, days: number): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

/** The due range of a preset, from the local day `today`. A week starts on Monday. */
export function dueRange(preset: DuePresetId, today: Date): Pick<WorkSearch, "dueFrom" | "dueTo"> {
    const monday = addDays(today, -((today.getDay() + 6) % 7));

    switch (preset) {
        case "overdue":
            return { dueFrom: undefined, dueTo: dayString(addDays(today, -1)) };
        case "today":
            return { dueFrom: dayString(today), dueTo: dayString(today) };
        case "this-week":
            return { dueFrom: dayString(monday), dueTo: dayString(addDays(monday, 6)) };
        case "next-week":
            return { dueFrom: dayString(addDays(monday, 7)), dueTo: dayString(addDays(monday, 13)) };
        case "this-month":
            return {
                dueFrom: dayString(new Date(today.getFullYear(), today.getMonth(), 1)),
                dueTo: dayString(new Date(today.getFullYear(), today.getMonth() + 1, 0)),
            };
    }
}

export interface BuiltinView {
    id: string;
    name: string;
    /** A function, so "Due this week" means the week of the day it is applied. */
    search: (today: Date) => Partial<WorkSearch>;
}

export const BUILTIN_VIEWS: readonly BuiltinView[] = [
    { id: "my-active", name: "My active", search: () => ({ state: ["active"], worker: ["me"] }) },
    { id: "assigned-to-me", name: "Assigned to me", search: () => ({ assignee: ["me"] }) },
    // The id stays for saved tab lists. A fixed item waits for any owner's confirm, whoever looks; the words say what it
    // lists, so "waits for me" stays free for the waits.
    { id: "waits-for-me", name: "To confirm", search: () => ({ state: ["fixed"] }) },
    { id: "spotted", name: "Spotted", search: () => ({ state: ["spotted"] }) },
    {
        id: "open-epics",
        name: "Open epics",
        search: () => ({ type: ["epic"], state: ["open", "active", "fixed", "reopened"] }),
    },
    { id: "due-this-week", name: "Due this week", search: (today) => dueRange("this-week", today) },
    { id: "overdue", name: "Overdue", search: (today) => dueRange("overdue", today) },
    {
        id: "unassigned",
        // The id stays for saved tab lists; "unassigned" now reads as no assignee, and this view lists the unclaimed.
        name: "Not claimed",
        search: () => ({ state: ["open", "reopened"], worker: ["none"] }),
    },
    { id: "no-severity", name: "No severity", search: () => ({ severity: ["none"] }) },
    // What can be handed out now (M3-5, M2-11): open, unclaimed, no open blocker, no open item below it.
    { id: "ready", name: "Ready", search: () => ({ ready: true }) },
    { id: "blocked", name: "Blocked", search: () => ({ blocked: true }) },
    // Every item that waits for somebody: a person, a role or a team (spec WorkWaitsTriggers P6), the owner too, so
    // the name says "someone"; My work lists what waits for the owner.
    { id: "waiting", name: "Waiting for someone", search: () => ({ waiting: ["any"] }) },
    // The waits a nudge is about (machine.reminders.wait): open a week or longer.
    { id: "waiting-week", name: "Waiting longer than a week", search: () => ({ waitingDays: 7 }) },
    {
        id: "recently-changed",
        name: "Recently changed",
        search: () => ({ view: "list", sort: "-updated", closed: true }),
    },
];

/** How many rows of the read a view shows, or undefined when only the store can say (see `nodeMatchesView`). */
export function countIn(nodes: readonly OutlineNode[], search: Partial<WorkSearch>): number | undefined {
    let count = 0;

    for (const node of nodes) {
        // The head of a project on the page across projects is no item.
        if (node.type === "project") {
            continue;
        }

        const hit = nodeMatchesView(node, search);

        if (hit === undefined) {
            return undefined;
        }

        count += hit ? 1 : 0;
    }

    return count;
}

export const LIST_TAB_IDS = ["all", "active", "monitoring", "snoozed", "history"] as const;
export type ListTabId = (typeof LIST_TAB_IDS)[number];

/** One tab above a project's list: a fixed filter written into the address, so the tab is a link. */
export interface ListTab {
    id: ListTabId;
    name: string;
    /** A function like a built-in view's, so a tab may name a day later. */
    search: (today: Date) => Partial<WorkSearch>;
    /** False where the page does not load the rows to count (History: closed items). */
    counted: boolean;
}

export const LIST_TABS: readonly ListTab[] = [
    { id: "all", name: "All", search: () => ({}), counted: false },
    { id: "active", name: "Active", search: () => ({ waiting: ["none"] }), counted: true },
    { id: "monitoring", name: "Monitoring", search: () => ({ waiting: ["any"] }), counted: true },
    { id: "snoozed", name: "Snoozed", search: () => ({ snoozed: "only" }), counted: true },
    { id: "history", name: "History", search: () => ({ closed: true, state: ["done", "dropped"] }), counted: false },
];

/** The keys the tabs write; a tab replaces all of them and leaves every other filter of the address. */
const TAB_KEYS = ["waiting", "snoozed", "closed", "state"] as const satisfies readonly (keyof WorkSearch)[];

/** The tab the address shows; "all" when the keys of the tabs match none of them. */
export function listTabOf(search: WorkSearch): ListTabId {
    const today = new Date();
    const found = LIST_TABS.find((tab) => {
        if (tab.id === "all") {
            return false;
        }

        const own = tab.search(today);
        // `closed=false` hides closed items, which is what a tab without `closed` shows too.
        return TAB_KEYS.every((key) => sameValue(own[key], search[key] === false ? undefined : search[key]));
    });

    return found?.id ?? "all";
}

/** The search after a press on a tab: the keys of the other tabs are cleared, then the tab's own are set. */
export function listTabPatch(search: WorkSearch, tab: ListTabId): WorkSearch {
    const own = LIST_TABS.find((entry) => entry.id === tab)?.search(new Date()) ?? {};
    return patchWorkSearch(search, { ...cleared(TAB_KEYS), ...own });
}

const VIEW_RESET = [...FILTER_KEYS, "group", "lanes", "sort"] as const satisfies readonly (keyof WorkSearch)[];

/** The patch that applies a view: its keys replace the filter and the shape. The view stays unless it names one. */
export function viewPatch(view: Partial<WorkSearch>): Partial<WorkSearch> {
    return { ...cleared(VIEW_RESET), ...view };
}

function picked(search: Partial<WorkSearch>): Record<string, unknown> {
    const kept: Record<string, unknown> = {};

    for (const key of [...FILTER_KEYS, ...SHAPE_KEYS]) {
        if (search[key] !== undefined) {
            kept[key] = search[key];
        }
    }

    return kept;
}

/** The search part of a workspace URL for a view, as the router writes it ("?state=…"), without the open item. */
export function viewSearchString(search: Partial<WorkSearch>): string {
    return stringifyWorkUrl(picked(search));
}

/** A stored view's search string read back through the workspace schema, so a key that no longer parses is dropped. */
export function parseViewSearch(text: string): WorkSearch {
    return parseWorkSearch(parseWorkUrl(text));
}

function sameValue(left: unknown, right: unknown): boolean {
    const norm = (value: unknown) => SafeJSON.stringify(Array.isArray(value) ? [...value].sort() : value);
    return norm(left) === norm(right);
}

/** True when the current search is what applying the view gives; `view` counts only when the saved view names one. */
export function viewMatches(view: Partial<WorkSearch>, current: WorkSearch): boolean {
    const keys: readonly (keyof WorkSearch)[] = view.view === undefined ? VIEW_RESET : [...VIEW_RESET, "view"];
    return keys.every((key) => sameValue(view[key], current[key]));
}

/** One saved view of "web.views": its search string, and the columns and sort of the grid when it was saved. */
export interface WebView {
    id: string;
    name: string;
    /** "all": every project; otherwise the one project it was saved for. */
    scope: string;
    /** The search part of a workspace URL. */
    search: string;
    columns?: string[];
    sort?: string[];
}

export interface WebViewsDoc {
    v: 1;
    views: WebView[];
}

export const WEB_VIEWS_KEY = "web.views";

const webViewSchema = z.object({
    id: z.string().check(z.minLength(1)),
    name: z.string().check(z.minLength(1)),
    scope: z.string().check(z.minLength(1)),
    search: z.string(),
    columns: z.optional(z.array(z.string())),
    sort: z.optional(z.array(z.string())),
});

const viewsDocSchema = z.object({ v: z.literal(1), views: z.array(z.unknown()) });

/** An id no other view of this browser has; the time keeps them in the order they were made. */
export function newViewId(now: number = Date.now()): string {
    return `v_${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** The views of the settings before "web.views" (v0: `{ name, project?, search }`), as views of the new shape. */
export function viewsFromSettings(saved: readonly SavedView[]): WebView[] {
    return saved.map((view, index) => ({
        id: `v_legacy${index}`,
        name: view.name,
        scope: view.project ?? "all",
        search: view.search,
    }));
}

/** The stored value of "web.views", in every shape it had; an entry that does not parse is left out. */
export function parseViewsDoc(raw: unknown): WebViewsDoc {
    const doc = viewsDocSchema.safeParse(raw);
    const entries: unknown[] = doc.success ? doc.data.views : Array.isArray(raw) ? raw : [];

    return {
        v: 1,
        views: entries.flatMap((entry, index) => {
            const view = webViewSchema.safeParse(entry);

            if (view.success) {
                return [view.data];
            }

            const old = z.object({
                name: z.string().check(z.minLength(1)),
                project: z.optional(z.string()),
                search: z.string(),
            });
            const legacy = old.safeParse(entry);
            return legacy.success
                ? viewsFromSettings([legacy.data]).map((v) => ({ ...v, id: `v_legacy${index}` }))
                : [];
        }),
    };
}

/** The saved views that apply in a project: those saved for it, and those saved for every project. */
export function viewsFor(views: readonly WebView[], project: string): WebView[] {
    return views.filter((view) => view.scope === "all" || view.scope === project);
}

/** The view of this name in this scope, the one a save under that name would replace. */
export function viewNamed(views: readonly WebView[], name: string, scope: string): WebView | undefined {
    const wanted = name.trim().toLowerCase();
    return views.find((view) => view.scope === scope && view.name.toLowerCase() === wanted);
}

/** The list with this view saved; a view with the same id is replaced in its place. */
export function upsertView(views: readonly WebView[], view: WebView): WebView[] {
    const at = views.findIndex((entry) => entry.id === view.id);
    return at === -1 ? [...views, view] : views.map((entry, index) => (index === at ? view : entry));
}

export function removeView(views: readonly WebView[], id: string): WebView[] {
    return views.filter((entry) => entry.id !== id);
}

/** The list with a removed view back at its old place. */
export function restoreView(views: readonly WebView[], view: WebView, at: number): WebView[] {
    const next = removeView(views, view.id);
    return [...next.slice(0, at), view, ...next.slice(at)];
}

/** True when the search narrows or shapes the rows, so a view of it is worth a name. */
export function hasFilter(search: Partial<WorkSearch>): boolean {
    return [...FILTER_KEYS, "group", "lanes", "sort"].some((key) => search[key as keyof WorkSearch] !== undefined);
}

/**
 * The operators a person may type in the search field (M2-9): "type:bug severity:critical,high -tag:q1 worker:none
 * no:severity". Each known operator becomes a filter; every other word stays the text query.
 */
export function parseQueryOperators(text: string): { patch: Partial<WorkSearch>; rest: string } {
    const patch: Partial<WorkSearch> = {};
    const rest: string[] = [];
    const add = <T extends string>(list: T[] | undefined, values: readonly T[]): T[] => [
        ...(list ?? []),
        ...values.filter((value) => !list?.includes(value)),
    ];

    for (const word of text.split(/\s+/).filter((part) => part.length > 0)) {
        const match = /^(-?)([a-z]+):(.+)$/i.exec(word);
        const values = match?.[3].split(",").filter((value) => value.length > 0) ?? [];
        const key = match?.[2].toLowerCase();
        const not = match?.[1] === "-";
        const pick = <T extends string>(vocab: readonly T[]) =>
            values.flatMap((value) => vocab.filter((entry) => entry === value.toLowerCase()));

        if (key === "state" && !not && pick(ITEM_STATES).length > 0) {
            patch.state = add(patch.state, pick(ITEM_STATES));
        } else if (key === "type" && !not && pick(ITEM_TYPES).length > 0) {
            patch.type = add(patch.type, pick(ITEM_TYPES));
        } else if ((key === "severity" || key === "sev") && !not && pick(SEVERITY_FILTERS).length > 0) {
            patch.severity = add(patch.severity, pick(SEVERITY_FILTERS));
        } else if (key === "tag" && values.length > 0) {
            if (not) {
                patch.notTag = add(patch.notTag, values);
            } else {
                patch.tag = add(patch.tag, values);
            }
        } else if (key === "worker" && !not && values.length > 0) {
            patch.worker = add(patch.worker, values);
        } else if (key === "no" && values.includes("severity")) {
            patch.severity = add(patch.severity, ["none"]);
        } else if (key === "no" && values.includes("worker")) {
            patch.worker = add(patch.worker, ["none"]);
        } else if (key === "is" && !not && values.includes("ready")) {
            patch.ready = true;
        } else if (key === "is" && values.includes("blocked")) {
            patch.blocked = !not;
        } else {
            rest.push(word);
        }
    }

    return { patch, rest: rest.join(" ") };
}

/** A search with the typed operators added to the filters it already has. */
export function withOperators(search: WorkSearch, patch: Partial<WorkSearch>): Partial<WorkSearch> {
    const merged: Partial<WorkSearch> = {};
    const union = <T extends string>(left: readonly T[] | undefined, right: readonly T[] | undefined) =>
        right === undefined ? undefined : [...new Set([...(left ?? []), ...right])];

    // Only the keys the operators name, so a plain query stays one replaced step of the history.
    if (patch.state !== undefined) {
        merged.state = union(search.state, patch.state);
    }

    if (patch.type !== undefined) {
        merged.type = union(search.type, patch.type);
    }

    if (patch.severity !== undefined) {
        merged.severity = union(search.severity, patch.severity);
    }

    if (patch.tag !== undefined) {
        merged.tag = union(search.tag, patch.tag);
    }

    if (patch.notTag !== undefined) {
        merged.notTag = union(search.notTag, patch.notTag);
    }

    if (patch.worker !== undefined) {
        merged.worker = union(search.worker, patch.worker);
    }

    if (patch.ready !== undefined) {
        merged.ready = patch.ready;
    }

    if (patch.blocked !== undefined) {
        merged.blocked = patch.blocked;
    }

    return merged;
}

/** True when every word of the query is in the text, in any order and case. */
export function matchesQuery(text: string, query: string): boolean {
    const haystack = text.toLowerCase();
    return query
        .toLowerCase()
        .split(/\s+/)
        .filter((word) => word.length > 0)
        .every((word) => haystack.includes(word));
}

export interface FoundItem {
    ref: string;
    title: string;
    state?: string;
    project?: string;
}

function text(row: Record<string, unknown>, key: string): string | undefined {
    const value = row[key];
    return typeof value === "string" ? value : undefined;
}

/** The rows of a `list` read with a ref and a title. The method answers loose records when it is asked for fields. */
export function foundItems(rows: readonly object[]): FoundItem[] {
    return rows.flatMap((row) => {
        const record: Record<string, unknown> = { ...row };
        const ref = text(record, "ref");
        const title = text(record, "title");

        if (ref === undefined || title === undefined) {
            return [];
        }

        return [{ ref, title, state: text(record, "state"), project: text(record, "project") }];
    });
}

export interface FacetOption {
    value: string;
    label: string;
    count?: number;
}

/**
 * The options of a vocabulary field in the store's order, each with its count. A value with no item is left out,
 * unless it is selected; while the counts load, every value shows.
 */
export function vocabOptions(
    values: readonly string[],
    counts: Record<string, number> | undefined,
    label: (value: string) => string,
    selected: readonly string[] = []
): FacetOption[] {
    return values
        .filter((value) => counts === undefined || (counts[value] ?? 0) > 0 || selected.includes(value))
        .map((value) => ({
            value,
            label: label(value),
            count: counts?.[value] ?? (counts === undefined ? undefined : 0),
        }));
}

/** The fields whose options carry a count of the rows a pick would show. */
export type FacetField = "state" | "type" | "severity" | "tag";

/**
 * The search the counts are read against: the same rows, without the facet filters, so each field can be counted
 * as if its own pick were not made yet (the worker stays: "me" is known to the store only).
 */
export function facetBase(search: WorkSearch): WorkSearch {
    return {
        ...search,
        state: undefined,
        type: undefined,
        severity: undefined,
        tag: undefined,
        tagMode: undefined,
        notTag: undefined,
    };
}

function tagsOf(node: Pick<OutlineNode, "tags">): string[] {
    return node.tags.map((tag) => tag.toLowerCase());
}

/** True when a node passes every facet filter of the search but the one of `skip`. */
function passesFacets(node: OutlineNode, search: WorkSearch, skip: FacetField | undefined): boolean {
    const tags = tagsOf(node);
    const severity = search.severity;
    const wanted = search.tag?.map((tag) => tag.toLowerCase());

    return (
        (skip === "state" || search.state === undefined || search.state.includes(node.state)) &&
        (skip === "type" || search.type === undefined || search.type.some((type) => type === node.type)) &&
        (skip === "severity" ||
            severity === undefined ||
            severity.some((value) => (value === "none" ? node.severity === undefined : node.severity === value))) &&
        (skip === "tag" ||
            wanted === undefined ||
            (search.tagMode === "all"
                ? wanted.every((tag) => tags.includes(tag))
                : wanted.some((tag) => tags.includes(tag)))) &&
        (search.notTag === undefined || !search.notTag.some((tag) => tags.includes(tag.toLowerCase())))
    );
}

/**
 * Whether a node shows under a view's search, for the count on a quick view tab; undefined when only the store can
 * say (the worker "me", a text query, a person the text or a comment names, who created an item, the parent it is under).
 */
export function nodeMatchesView(node: OutlineNode, search: Partial<WorkSearch>): boolean | undefined {
    if (
        search.q !== undefined ||
        search.about !== undefined ||
        search.createdBy !== undefined ||
        search.under !== undefined ||
        search.worker?.includes("me") === true ||
        search.assignee?.some((value) => value.toLowerCase() === "me") === true
    ) {
        return undefined;
    }

    if (!node.match || node.type === "project") {
        return false;
    }

    const due = node.due;
    const worker = search.worker;
    return (
        passesFacets(node, { ...search }, undefined) &&
        (search.for === undefined || node.for === search.for) &&
        (worker === undefined ||
            worker.some((value) => (value === "none" ? node.worker === undefined : node.worker === value))) &&
        (search.dueFrom === undefined || (due !== undefined && due >= search.dueFrom)) &&
        (search.dueTo === undefined || (due !== undefined && due <= search.dueTo)) &&
        (search.ready === undefined || node.ready === search.ready) &&
        (search.blocked === undefined || blockersOf(node) > 0 === search.blocked) &&
        (search.waiting === undefined || waitsFor(node, search.waiting)) &&
        (search.assignee === undefined || assignedTo(node, search.assignee)) &&
        (search.snoozed !== "only" || node.waiting?.until !== undefined) &&
        (search.waitingDays === undefined ||
            (node.waiting !== undefined && Date.parse(node.waiting.since) <= Date.now() - search.waitingDays * DAY_MS))
    );
}

export interface FacetCounts {
    states: Record<string, number>;
    types: Record<string, number>;
    /** "none" counts the items nobody judged. */
    severities: Record<string, number>;
    /** Without case; each tag in the spelling most of its items use. */
    tags: { tag: string; count: number }[];
}

/**
 * The counts of the menu, read from the rows of `facetBase(search)`: each option counts the matching rows that a pick
 * of it would show beside the other filters, so the number on an option is the number of rows the list shows.
 */
export function facetCounts(nodes: readonly OutlineNode[], search: WorkSearch): FacetCounts {
    const counts: FacetCounts = { states: {}, types: {}, severities: {}, tags: [] };
    const tagCount = new Map<string, { count: number; spellings: Map<string, number> }>();
    const bump = (record: Record<string, number>, key: string) => {
        record[key] = (record[key] ?? 0) + 1;
    };

    for (const node of nodes) {
        if (!node.match || node.type === "project") {
            continue;
        }

        if (passesFacets(node, search, "state")) {
            bump(counts.states, node.state);
        }

        if (passesFacets(node, search, "type")) {
            bump(counts.types, node.type);
        }

        if (passesFacets(node, search, "severity")) {
            bump(counts.severities, node.severity ?? "none");
        }

        if (passesFacets(node, search, "tag")) {
            // In match-all a further tag narrows the rows that already hold the picked ones.
            const held = tagsOf(node);
            const narrows =
                search.tagMode !== "all" || (search.tag ?? []).every((tag) => held.includes(tag.toLowerCase()));

            for (const tag of narrows ? new Set(node.tags) : []) {
                const entry = tagCount.get(tag.toLowerCase()) ?? { count: 0, spellings: new Map<string, number>() };
                entry.count++;
                entry.spellings.set(tag, (entry.spellings.get(tag) ?? 0) + 1);
                tagCount.set(tag.toLowerCase(), entry);
            }
        }
    }

    counts.tags = [...tagCount.values()]
        .map((entry) => ({
            tag: [...entry.spellings.entries()].sort((a, b) => b[1] - a[1])[0][0],
            count: entry.count,
        }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    return counts;
}

/** Items as menu options by title; two items with one title show their refs, since the menu answers with the label. */
export function titleOptions(rows: readonly { ref: string; title: string }[]): FacetOption[] {
    const seen = new Map<string, number>();

    for (const row of rows) {
        seen.set(row.title, (seen.get(row.title) ?? 0) + 1);
    }

    return rows.map((row) => ({
        value: row.ref,
        label: (seen.get(row.title) ?? 0) > 1 ? `${row.title} · ${row.ref}` : row.title,
    }));
}

export const KEY_GROUPS = ["Move", "Item", "View", "Find"] as const satisfies readonly WorkKeySpec["group"][];

export interface KeyRow {
    id: string;
    label: string;
    /** Every shortcut of this action: "." and "mod+k" both open the command menu. */
    keys: string[];
}

/** The key table in the sheet's sections; two shortcuts of one action share a row. */
export function keysByGroup(): { group: WorkKeySpec["group"]; rows: KeyRow[] }[] {
    return KEY_GROUPS.map((group) => {
        const rows: KeyRow[] = [];

        for (const spec of WORK_KEYS.filter((entry) => entry.group === group)) {
            const same = rows.find((row) => row.label === spec.label);

            if (same === undefined) {
                rows.push({ id: spec.id, label: spec.label, keys: [spec.keys] });
            } else {
                same.keys.push(spec.keys);
            }
        }

        return { group, rows };
    });
}

/** The presses of a shortcut: "g t" is two, "mod+k" one. */
export function keySteps(keys: string): string[] {
    return keys.split(" ").filter((step) => step.length > 0);
}

/** The rows the Parent filter offers: every item with something below it, closed ones too, and each open epic. */
export function parentRows(nodes: readonly OutlineNode[]): { ref: string; title: string }[] {
    const rows = new Map<string, string>();

    for (const node of nodes) {
        if (
            node.via !== "member" &&
            (node.children > 0 || (node.type === "epic" && OPEN_STATES.some((state) => state === node.state)))
        ) {
            rows.set(node.ref, node.title);
        }
    }

    return [...rows].map(([ref, title]) => ({ ref, title }));
}

/**
 * A view that names a parent item belongs to that item's project. A view for every project takes the project the
 * page shows; with none to take, the parent leaves the search.
 */
export function withParentScope(view: WebView, project: string | undefined): WebView {
    const { under, ...rest } = parseViewSearch(view.search);

    if (under === undefined || view.scope !== "all") {
        return view;
    }

    return project ? { ...view, scope: project } : { ...view, search: viewSearchString(rest) };
}
