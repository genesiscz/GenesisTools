/**
 * The search params of the workspace as one schema, so a URL is a query a person can share. A value that does not
 * parse is dropped, never an error: an old link still opens.
 */
import { ITEM_STATES, ITEM_TYPES, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { z } from "zod";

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
] as const;
export type WorkGroup = (typeof WORK_GROUPS)[number];

const text = z.string().min(1).optional().catch(undefined);
const day = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .catch(undefined);

export const workSearchSchema = z.object({
    view: z.enum(WORK_VIEWS).optional().catch(undefined),
    state: z.array(z.enum(ITEM_STATES)).optional().catch(undefined),
    type: z.array(z.enum(ITEM_TYPES)).optional().catch(undefined),
    severity: z.array(z.enum(SEVERITIES)).optional().catch(undefined),
    /** One tag: the store's outline filters by one. */
    tag: text,
    worker: text,
    for: text,
    /** Only what hangs under this item. */
    under: text,
    q: text,
    /** Show done and dropped items too. */
    closed: z.boolean().optional().catch(undefined),
    dueFrom: day,
    dueTo: day,
    /** List: the group heads. Board: the columns. */
    group: z.enum(WORK_GROUPS).optional().catch(undefined),
    /** List: the second level of group heads, inside each group of `group`. */
    thenBy: z.enum(WORK_GROUPS).optional().catch(undefined),
    /** All projects: only these projects. Absent: every project. */
    projects: z.array(z.string().min(1)).optional().catch(undefined),
    /** Board: one lane per top-level parent. */
    lanes: z.enum(["none", "parent"]).optional().catch(undefined),
    /** Timeline: the scale. */
    zoom: z.enum(WORK_ZOOMS).optional().catch(undefined),
    /** Timeline: only the items with a day, and the path to each. */
    dated: z.boolean().optional().catch(undefined),
    /** Column names joined by commas, first key first; a leading "-" sorts that key down ("-severity,due"). */
    sort: text,
    /** The item whose detail is open. */
    item: text,
});

export type WorkSearch = z.output<typeof workSearchSchema>;

export function parseWorkSearch(raw: Record<string, unknown>): WorkSearch {
    return workSearchSchema.parse(raw);
}

/** A search with one patch applied; a key set to undefined or to an empty list leaves the URL. */
export function patchWorkSearch(search: WorkSearch, patch: Partial<WorkSearch>): WorkSearch {
    const next: Record<string, unknown> = { ...search, ...patch };

    for (const [key, value] of Object.entries(next)) {
        // `closed: false` stays in the address: it hides closed items where the setting shows them.
        const off = value === false && key !== "closed";

        if (value === undefined || off || (Array.isArray(value) && value.length === 0)) {
            delete next[key];
        }
    }

    return workSearchSchema.parse(next);
}
