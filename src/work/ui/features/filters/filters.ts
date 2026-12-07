/**
 * The filter of the workspace as plain data: the chips the bar shows for a search, the patch each control sends, the
 * due presets, the saved views and the rows of the key sheet. Every function is pure, so the bar, the palette and
 * their tests read one set of rules.
 */
import { WORK_KEYS, type WorkKeySpec } from "@app/work/ui/lib/keys";
import { parseWorkSearch, type WorkSearch } from "@app/work/ui/lib/search";
import type { SavedView } from "@app/work/ui/lib/settings";
import { severityFace, stateFace, typeFace } from "@app/work/ui/lib/vocab";
import { SafeJSON } from "@genesiscz/utils/json";
import { defaultParseSearch, defaultStringifySearch } from "@tanstack/react-router";

/** The keys of the search that narrow the rows. */
export const FILTER_KEYS = [
    "state",
    "type",
    "severity",
    "tag",
    "worker",
    "for",
    "under",
    "q",
    "closed",
    "dueFrom",
    "dueTo",
] as const satisfies readonly (keyof WorkSearch)[];

/** The keys that shape the rows without narrowing them. A saved view keeps them; `item` (the open detail) it never keeps. */
export const SHAPE_KEYS = ["view", "group", "lanes", "sort"] as const satisfies readonly (keyof WorkSearch)[];

export type FilterChipId = "state" | "type" | "severity" | "tag" | "worker" | "for" | "under" | "due" | "closed";

export interface FilterChipData {
    id: FilterChipId;
    label: string;
    value: string;
}

const CHIP_KEYS: Record<FilterChipId, readonly (keyof WorkSearch)[]> = {
    state: ["state"],
    type: ["type"],
    severity: ["severity"],
    tag: ["tag"],
    worker: ["worker"],
    for: ["for"],
    under: ["under"],
    due: ["dueFrom", "dueTo"],
    closed: ["closed"],
};

function cleared(keys: readonly (keyof WorkSearch)[]): Partial<WorkSearch> {
    const patch: Partial<WorkSearch> = {};

    for (const key of keys) {
        patch[key] = undefined;
    }

    return patch;
}

export function workerLabel(worker: string): string {
    return worker === "me" ? "Me" : worker;
}

/** A day of the URL (YYYY-MM-DD) as the local midnight of that day. */
export function dayDate(day: string): Date {
    const [year, month, date] = day.split("-").map(Number);
    return new Date(year, month - 1, date);
}

/** The local day of a date, as the URL writes it. */
export function dayString(date: Date): string {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
}

const SHORT_DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

export function dueLabel(from: string | undefined, to: string | undefined): string {
    const show = (day: string) => SHORT_DAY.format(dayDate(day));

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
        chips.push({ id: "type", label: "Type", value: search.type.map((type) => typeFace(type).label).join(", ") });
    }

    if (search.severity !== undefined) {
        const labels = search.severity.map((severity) => severityFace(severity)?.label ?? severity);
        chips.push({ id: "severity", label: "Severity", value: labels.join(", ") });
    }

    if (search.tag !== undefined) {
        chips.push({ id: "tag", label: "Tag", value: search.tag });
    }

    if (search.worker !== undefined) {
        chips.push({ id: "worker", label: "Worker", value: workerLabel(search.worker) });
    }

    if (search.for !== undefined) {
        chips.push({ id: "for", label: "For", value: search.for });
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

    return chips;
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
    { id: "my-active", name: "My active", search: () => ({ state: ["active"], worker: "me" }) },
    { id: "waits-for-me", name: "Waits for me", search: () => ({ state: ["fixed"] }) },
    { id: "spotted", name: "Spotted", search: () => ({ state: ["spotted"] }) },
    {
        id: "open-epics",
        name: "Open epics",
        search: () => ({ type: ["epic"], state: ["open", "active", "fixed", "reopened"] }),
    },
    { id: "due-this-week", name: "Due this week", search: (today) => dueRange("this-week", today) },
    {
        id: "recently-changed",
        name: "Recently changed",
        search: () => ({ view: "list", sort: "-updated", closed: true }),
    },
];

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
    return defaultStringifySearch(picked(search));
}

/** A stored view's search string read back through the workspace schema, so a key that no longer parses is dropped. */
export function parseViewSearch(text: string): WorkSearch {
    return parseWorkSearch(defaultParseSearch(text));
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

/** The saved views that apply in a project: those saved for it, and those saved for every project. */
export function viewsFor(saved: readonly SavedView[], project: string): SavedView[] {
    return saved.filter((view) => view.project === undefined || view.project === project);
}

/** The list with this view saved; a view of the same name and project is replaced in its place. */
export function upsertView(saved: readonly SavedView[], view: SavedView): SavedView[] {
    const at = saved.findIndex((entry) => entry.name === view.name && entry.project === view.project);
    return at === -1 ? [...saved, view] : saved.map((entry, index) => (index === at ? view : entry));
}

export function removeView(saved: readonly SavedView[], view: SavedView): SavedView[] {
    return saved.filter((entry) => !(entry.name === view.name && entry.project === view.project));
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

/** The key table in the sheet's sections. */
export function keysByGroup(): { group: WorkKeySpec["group"]; keys: WorkKeySpec[] }[] {
    return KEY_GROUPS.map((group) => ({ group, keys: WORK_KEYS.filter((spec) => spec.group === group) }));
}

/** The presses of a shortcut: "g t" is two, "mod+k" one. */
export function keySteps(keys: string): string[] {
    return keys.split(" ").filter((step) => step.length > 0);
}
