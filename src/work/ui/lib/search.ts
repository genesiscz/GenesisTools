/**
 * The search params of the workspace as one schema, so a URL is a query a person can share. A value that does not
 * parse is dropped, never an error: an old link still opens.
 */
import { ITEM_STATES, ITEM_TYPES, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { useMemo } from "react";
import { z } from "zod/mini";

export const WORK_VIEWS = ["tree", "list", "board", "timeline"] as const;
export type WorkView = (typeof WORK_VIEWS)[number];

/** How wide a day is on the timeline. */
export const WORK_ZOOMS = ["day", "week", "month"] as const;
export type WorkZoom = (typeof WORK_ZOOMS)[number];

/** The board reads the first five; the list also groups by project, tag, due day and last change. */
export const WORK_GROUPS = [
    "state",
    "type",
    "severity",
    "worker",
    "parent",
    "project",
    "tag",
    "due",
    "updated",
    "estimate",
] as const;
export type WorkGroup = (typeof WORK_GROUPS)[number];

const text = z.catch(z.optional(z.string().check(z.minLength(1))), undefined);

/** A severity filter may also ask for the items nobody judged yet. */
export const SEVERITY_FILTERS = [...SEVERITIES, "none"] as const;
export type SeverityFilter = (typeof SEVERITY_FILTERS)[number];

/**
 * A list of the URL: a repeated param ("?tag=a&tag=b"), one value, or a comma list. One value that does not parse
 * drops the list, so an old link still opens.
 */
function listOf<T extends z.ZodMiniType<string>>(item: T) {
    return z.catch(
        z.optional(
            z.pipe(
                z.transform((value) =>
                    typeof value === "string" ? value.split(",").filter((part) => part.length > 0) : value
                ),
                z.array(item).check(z.minLength(1))
            )
        ),
        undefined
    );
}
const day = z.catch(z.optional(z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}$/))), undefined);

/** Board: the swimlanes, one per top-level parent or per value of a field (M2-11). */
export const BOARD_LANES = ["none", "parent", "worker", "severity", "project", "tag"] as const;
export type BoardLane = (typeof BOARD_LANES)[number];

export const workSearchSchema = z.object({
    view: z.catch(z.optional(z.enum(WORK_VIEWS)), undefined),
    state: listOf(z.enum(ITEM_STATES)),
    type: listOf(z.enum(ITEM_TYPES)),
    /** "none" keeps the items with no severity. */
    severity: listOf(z.enum(SEVERITY_FILTERS)),
    /** Tags, without case: any of them, or all of them with `tagMode=all`. */
    tag: listOf(z.string().check(z.minLength(1))),
    tagMode: z.catch(z.optional(z.enum(["any", "all"])), undefined),
    /** None of these tags. */
    notTag: listOf(z.string().check(z.minLength(1))),
    /** The last worker: "me", "none" or a session id; several mean any of them. */
    worker: listOf(z.string().check(z.minLength(1))),
    /** Who made the item: "me", "owner", "agent" or a session id; several mean any of them (M2-4). */
    createdBy: listOf(z.string().check(z.minLength(1))),
    for: text,
    /** Whom an item waits for, without case: "any" (every waiting item), "none" (no wait) or a who; several: any. */
    waiting: listOf(z.string().check(z.minLength(1))),
    /** Who should do it, without case: "me", "any" (every assigned item), "none" (nobody assigned) or a name; several: any. */
    assignee: listOf(z.string().check(z.minLength(1))),
    /** About a person (w_o3zg6wel): given to them, for them, waiting for them, or named in the text or a comment. */
    about: listOf(z.string().check(z.minLength(1))),
    /** Snoozed items: absent hides the ones snoozed until a later day, "show" lists them too, "only" lists only them. */
    snoozed: z.catch(z.optional(z.enum(["show", "only"])), undefined),
    /** Only the waits open at least this many days. */
    waitingDays: z.catch(
        z.optional(
            z.pipe(
                z.transform((value) => (typeof value === "string" ? Number(value) : value)),
                z.int().check(z.minimum(0))
            )
        ),
        undefined
    ),
    /** Only what hangs under this item. */
    under: text,
    q: text,
    /** Show done and dropped items too. */
    closed: z.catch(z.optional(z.boolean()), undefined),
    /** Only what someone can start now: open, unclaimed, no open blocker, no open item below it (M3-5). */
    ready: z.catch(z.optional(z.boolean()), undefined),
    /** true: only the items an open item blocks; false: only the items nothing blocks (M3-4). */
    blocked: z.catch(z.optional(z.boolean()), undefined),
    dueFrom: day,
    dueTo: day,
    /** List: the group heads. Board: the columns. */
    group: z.catch(z.optional(z.enum(WORK_GROUPS)), undefined),
    /** List: the second level of group heads, inside each group of `group`. */
    thenBy: z.catch(z.optional(z.enum(WORK_GROUPS)), undefined),
    /** All projects: only these projects. Absent: every project. */
    projects: z.catch(z.optional(z.array(z.string().check(z.minLength(1)))), undefined),
    /** Board: the swimlanes, by top-level parent or by worker, severity, project or first tag. */
    lanes: z.catch(z.optional(z.enum(BOARD_LANES)), undefined),
    /** Timeline: the scale. */
    zoom: z.catch(z.optional(z.enum(WORK_ZOOMS)), undefined),
    /** Timeline: only the items with a day, and the path to each. */
    dated: z.catch(z.optional(z.boolean()), undefined),
    /** Column names joined by commas, first key first; a leading "-" sorts that key down ("-severity,due"). */
    sort: text,
    /** The item whose detail is open. */
    item: text,
});

export type WorkSearch = z.output<typeof workSearchSchema>;

/** A path segment of the address decoded; a malformed one stays as it was typed. */
export function decodedSegment(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch (error) {
        console.debug("[work] an address segment that does not decode", error);
        return segment;
    }
}

export function parseWorkSearch(raw: Record<string, unknown>): WorkSearch {
    return workSearchSchema.parse(raw);
}

/**
 * The address of a page as its own parser reads it. The router hands a page every value of the address, also one that
 * `validateSearch` left out, so `?tab=nope` reached the page as typed and stopped it.
 */
export function usePageSearch<T>(typed: object, parse: (raw: Record<string, unknown>) => T): T {
    return useMemo(() => parse({ ...typed }), [typed, parse]);
}

/** A search with one patch applied; a key set to undefined or to an empty list leaves the URL. */
export function patchWorkSearch(search: WorkSearch, patch: Partial<WorkSearch>): WorkSearch {
    const next: Record<string, unknown> = { ...search, ...patch };

    for (const [key, value] of Object.entries(next)) {
        // `closed: false` stays in the address: it hides closed items where the setting shows them. `blocked: false`
        // is a filter of its own: only the items nothing blocks.
        const off = value === false && key !== "closed" && key !== "blocked";

        if (value === undefined || off || (Array.isArray(value) && value.length === 0)) {
            delete next[key];
        }
    }

    return workSearchSchema.parse(next);
}
