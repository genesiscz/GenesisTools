/**
 * What each building block holds (round 4). The blocks that list open items read the one outline of every open item
 * that the overview and my work read (`openOutlineParams`), so a screen of several blocks makes one read; "Changed
 * lately" reads the last changed items, and the places and searches come from the server's UI state.
 */
import type { WebView } from "@app/work/ui/features/filters/filters";
import { isOpenItem, myWork } from "@app/work/ui/features/overview/needs-model";
import type { ItemLine } from "@app/work/ui/features/overview/overview-model";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { z } from "zod/mini";

/** The most open items one outline read brings: the overview's and my work's limit, so the read is shared. */
export const OPEN_OUTLINE_LIMIT = 20000;

/** Every open item of every project or of one, every level: the same read as the overview and my work. */
export function openOutlineParams(project: string | undefined): {
    all?: boolean;
    project?: string;
    depth: number;
    limit: number;
} {
    return project === undefined
        ? { all: true, depth: 32, limit: OPEN_OUTLINE_LIMIT }
        : { project, depth: 32, limit: OPEN_OUTLINE_LIMIT };
}

/** "Newly added" looks back this many days. */
export const NEW_DAYS = 14;
/** "Changed lately" looks back this many days. */
export const CHANGED_DAYS = 7;

const DAY_MS = 86_400_000;

export interface BlockScope {
    /** Only this project; every project when absent. */
    project?: string;
    now?: Date;
    /** How far back the block looks. */
    days?: number;
}

function cutoff(now: Date, days: number): string {
    return new Date(now.getTime() - days * DAY_MS).toISOString();
}

/** Each ref once, where it first shows: a member of a handoff shows twice in an outline. */
function once<T extends { ref: string }>(rows: readonly T[]): T[] {
    const seen = new Set<string>();
    return rows.filter((row) => {
        if (seen.has(row.ref)) {
            return false;
        }

        seen.add(row.ref);
        return true;
    });
}

function inProject(project: string | undefined): (row: { project: string }) => boolean {
    return (row) => project === undefined || row.project === project;
}

/** Open items added in the last days, the newest first. */
export function newlyAdded(
    nodes: readonly OutlineNode[],
    { project, now = new Date(), days = NEW_DAYS }: BlockScope = {}
): OutlineNode[] {
    const from = cutoff(now, days);
    const added = nodes.filter((node) => isOpenItem(node) && inProject(project)(node) && node.createdTs >= from);
    return once(added).sort((a, b) => b.createdTs.localeCompare(a.createdTs));
}

/** Items changed in the last days, the last change first, from a `list` read in the order updated. */
export function changedLately(
    lines: readonly ItemLine[],
    { project, now = new Date(), days = CHANGED_DAYS }: BlockScope = {}
): ItemLine[] {
    const from = cutoff(now, days);
    const changed = lines.filter((line) => inProject(project)(line) && line.updated >= from);
    return once(changed).sort((a, b) => b.updated.localeCompare(a.updated));
}

const NOT_MINE = { created: new Set<string>(), spotted: new Set<string>() };

/** The open items the owner holds active, the last changed first. */
export function myActiveItems(nodes: readonly OutlineNode[], project?: string): OutlineNode[] {
    return once(myWork(nodes, NOT_MINE).active.filter(inProject(project))).sort((a, b) =>
        b.updatedTs.localeCompare(a.updatedTs)
    );
}

/** The open items whose wait names the owner, the longest waiting first. */
export function waitingForMe(nodes: readonly OutlineNode[], project?: string): OutlineNode[] {
    return once(myWork(nodes, NOT_MINE).asked.filter(inProject(project))).sort((a, b) =>
        (a.waiting?.since ?? "").localeCompare(b.waiting?.since ?? "")
    );
}

/** The saved views of one project, or every view; a view saved for every project shows only without a project. */
export function viewsFor(views: readonly WebView[], project: string | undefined): WebView[] {
    return views.filter((view) => project === undefined || view.scope === project);
}

/** The recent searches under "web.searches": the newest first, at most `SEARCHES_MAX`. */
export const WEB_SEARCHES_KEY = "web.searches";
export const SEARCHES_MAX = 20;
/** A search typed on from the last one within this time replaces it, so "atl" then "atlas" is one search. */
export const SEARCH_MERGE_MS = 60_000;

export interface RecentSearch {
    q: string;
    ts: string;
}

export interface SearchesDoc {
    v: 1;
    items: RecentSearch[];
}

const searchSchema = z.object({ q: z.string().check(z.minLength(1)), ts: z.string() });
const searchesDocSchema = z.object({ v: z.literal(1), items: z.array(z.unknown()) });

/** Every entry that parses; a stored value of another shape gives an empty list. */
export function parseSearches(raw: unknown): SearchesDoc {
    const doc = searchesDocSchema.safeParse(raw);

    if (!doc.success) {
        return { v: 1, items: [] };
    }

    const items = doc.data.items.flatMap((item) => {
        const parsed = searchSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
    });
    return { v: 1, items: items.slice(0, SEARCHES_MAX) };
}

/** One spelling of a query: the words once spaced, without case. */
export function searchKey(query: string): string {
    return query.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Puts the search first; the same words again move up, and words typed on from the last search replace it. */
export function recordSearch(doc: SearchesDoc, query: string, now: Date = new Date()): SearchesDoc {
    const text = query.trim().replace(/\s+/g, " ");

    if (text === "") {
        return doc;
    }

    const key = searchKey(text);
    const first = doc.items[0];
    const firstKey = first === undefined ? "" : searchKey(first.q);
    const typedOn =
        first !== undefined &&
        now.getTime() - Date.parse(first.ts) < SEARCH_MERGE_MS &&
        (key.startsWith(firstKey) || firstKey.startsWith(key));
    const rest = doc.items.filter((item, at) => searchKey(item.q) !== key && !(typedOn && at === 0));
    return { v: 1, items: [{ q: text, ts: now.toISOString() }, ...rest].slice(0, SEARCHES_MAX) };
}

export function forgetSearch(doc: SearchesDoc, query: string): SearchesDoc {
    const key = searchKey(query);
    return { v: 1, items: doc.items.filter((item) => searchKey(item.q) !== key) };
}
