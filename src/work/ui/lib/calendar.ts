/**
 * The calendar's choices that the settings keep (round 4), in one place, so the settings schema and the calendar read
 * the same lists. The list beside the calendar keeps its search, filters and order in the address here too (V-15).
 */
import type { WorkSearch } from "@app/work/ui/lib/search";

/** The order of the list beside the calendar: the last change first, or the oldest first. */
export const CALENDAR_LIST_SORTS = ["updated", "created"] as const;
export type CalendarListSort = (typeof CALENDAR_LIST_SORTS)[number];

export const LIST_SORT_LABEL: Record<CalendarListSort, string> = { updated: "Last changed", created: "Oldest first" };

/**
 * What a calendar cell shows items by: a day a person plans (due, start), or a day that is a fact (created, last
 * changed, closed). The address and the setting keep these words (`?show=changed`).
 */
export const CALENDAR_DAY_KINDS = ["due", "start", "created", "changed", "closed"] as const;
export type CalendarDayKind = (typeof CALENDAR_DAY_KINDS)[number];

/** One family of words for the menu, the line over the days and the settings row: each names the day it is. */
export const DAY_KIND_LABEL: Record<CalendarDayKind, string> = {
    due: "Day it is due",
    start: "Day it starts",
    created: "Day it was created",
    changed: "Day it last changed",
    closed: "Day it was closed",
};

/** A day kind from the address or a saved setting; "updated", the word before round 4's fix, reads as "changed". */
export function calendarDayKind(value: unknown): CalendarDayKind | undefined {
    const word = value === "updated" ? "changed" : value;
    return CALENDAR_DAY_KINDS.find((kind) => kind === word);
}

/**
 * The address keys the list beside the calendar keeps (V-15): the search and the filters by the names the other lists
 * use (`q`, `state`, `type`, `tag` …), so a filter learned on one list works on this one, and a reload or a pasted
 * address gives the same list. Every one of them is something the list can narrow by, typed or picked.
 */
export const CALENDAR_LIST_KEYS = [
    "q",
    "state",
    "type",
    "severity",
    "tag",
    "tagMode",
    "notTag",
    "worker",
    "ready",
    "blocked",
    "projects",
] as const satisfies readonly (keyof WorkSearch)[];
export type CalendarListKey = (typeof CALENDAR_LIST_KEYS)[number];
export type CalendarListFilters = Pick<WorkSearch, CalendarListKey>;

function copyKey<K extends CalendarListKey>(to: CalendarListFilters, from: CalendarListFilters, key: K): void {
    const value = from[key];

    if (value !== undefined) {
        to[key] = value;
    }
}

/** The list's search and filters of a search: the keys above that hold a value, and nothing else. */
export function calendarListFilters(search: CalendarListFilters): CalendarListFilters {
    const out: CalendarListFilters = {};

    for (const key of CALENDAR_LIST_KEYS) {
        copyKey(out, search, key);
    }

    return out;
}

/** True when a search or a filter narrows the list, so its count says "12 of 203". */
export function isNarrowed(filters: CalendarListFilters): boolean {
    return CALENDAR_LIST_KEYS.some((key) => key !== "tagMode" && filters[key] !== undefined);
}

/** Every key of the list set to nothing: the patch that takes the list's filters out of the address. */
export const NO_LIST_FILTERS: Record<CalendarListKey, undefined> = {
    q: undefined,
    state: undefined,
    type: undefined,
    severity: undefined,
    tag: undefined,
    tagMode: undefined,
    notTag: undefined,
    worker: undefined,
    ready: undefined,
    blocked: undefined,
    projects: undefined,
};

/** The list's order in the address, in the grid's words: "-updated" is the last change first. */
export const LIST_SORT_WORD = { updated: "-updated", created: "created" } as const satisfies Record<
    CalendarListSort,
    string
>;
export type ListSortWord = (typeof LIST_SORT_WORD)[CalendarListSort];

/** The order an address names, or undefined for a word that names none. */
export function listSortOf(word: unknown): CalendarListSort | undefined {
    return CALENDAR_LIST_SORTS.find((sort) => LIST_SORT_WORD[sort] === word);
}
