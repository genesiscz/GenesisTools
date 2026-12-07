/**
 * The pure part of the grid: the outline's flat pre-order list as table rows, the open set, the tick of a parent,
 * the move a drop asks for, and the column list of the settings. No React here, so the test reads it directly.
 */

import type { WorkSearch } from "@app/work/ui/lib/search";
import { GRID_COLUMNS } from "@app/work/ui/lib/settings";
import { SafeJSON } from "@genesiscz/utils/json";
import type { OutlineNode } from "@genesiscz/utils/work/tree";

export type GridColumn = (typeof GRID_COLUMNS)[number];

/** One row of the table: an outline node and, in the tree, the rows under it. */
export interface GridItem {
    node: OutlineNode;
    subRows: GridItem[];
}

/** The outline's pre-order list as a tree. A node's parent is the last node one level up before it. */
export function treeItems(nodes: readonly OutlineNode[]): GridItem[] {
    const roots: GridItem[] = [];
    const path: GridItem[] = [];

    for (const node of nodes) {
        const item: GridItem = { node, subRows: [] };
        const parent = node.depth > 0 ? path[node.depth - 1] : undefined;
        (parent === undefined ? roots : parent.subRows).push(item);
        path[node.depth] = item;
        path.length = node.depth + 1;
    }

    return roots;
}

/**
 * The list: each item that matches the search once, in the outline's order. The path nodes only give a match its
 * place in the tree, and an item that hangs in two places (a member of a handoff) shows once.
 */
export function listItems(nodes: readonly OutlineNode[]): GridItem[] {
    const seen = new Set<string>();
    const items: GridItem[] = [];

    for (const node of nodes) {
        if (!node.match || seen.has(node.ref)) {
            continue;
        }

        seen.add(node.ref);
        items.push({ node, subRows: [] });
    }

    return items;
}

/** The search keys that narrow the outline to matches and their paths. `under` and `closed` do not. */
const FILTER_KEYS = ["q", "state", "type", "severity", "tag", "worker", "for", "dueFrom", "dueTo"] as const;

/** One string per filter, or undefined when nothing filters. The open set of a filtered view lives only for it. */
export function filterKey(search: WorkSearch): string | undefined {
    const parts = FILTER_KEYS.filter((key) => search[key] !== undefined).map(
        (key) => `${key}=${SafeJSON.stringify(search[key])}`
    );
    return parts.length === 0 ? undefined : parts.join("&");
}

/** The rows a person opened or closed by hand, by outline key. A key not in it follows the default. */
export type OpenOverrides = Readonly<Record<string, boolean>>;

/** A row is open down to `openLevels`; a row that is only the path to a match is open too, so the match shows. */
export function opensByDefault(node: OutlineNode, openLevels: number): boolean {
    return node.depth < openLevels || !node.match;
}

function eachParent(items: readonly GridItem[], visit: (item: GridItem) => void): void {
    for (const item of items) {
        if (item.subRows.length > 0) {
            visit(item);
            eachParent(item.subRows, visit);
        }
    }
}

/** The table's expanded set: the open rows that have rows under them. */
export function expandedOf(
    items: readonly GridItem[],
    overrides: OpenOverrides,
    openLevels: number
): Record<string, boolean> {
    const expanded: Record<string, boolean> = {};
    eachParent(items, ({ node }) => {
        if (overrides[node.key] ?? opensByDefault(node, openLevels)) {
            expanded[node.key] = true;
        }
    });
    return expanded;
}

/**
 * The overrides after the table asked for a new expanded set (`true` opens every row). A row that now matches its
 * default leaves the record, so the stored set holds only what the person changed.
 */
export function nextOverrides(
    items: readonly GridItem[],
    overrides: OpenOverrides,
    openLevels: number,
    next: true | Readonly<Record<string, boolean>>
): Record<string, boolean> {
    const result: Record<string, boolean> = { ...overrides };
    eachParent(items, ({ node }) => {
        const fallback = opensByDefault(node, openLevels);
        const was = overrides[node.key] ?? fallback;
        const wants = next === true || next[node.key] === true;

        if (wants === was) {
            return;
        }

        if (wants === fallback) {
            delete result[node.key];
        } else {
            result[node.key] = wants;
        }
    });
    return result;
}

export type Tick = "all" | "some" | "none";

/**
 * The tick of each row by key. A row with rows under it is `all` when it and everything under it is selected,
 * `none` when nothing is, and `some` between.
 */
export function ticksOf(items: readonly GridItem[], selected: ReadonlySet<string>): Map<string, Tick> {
    const ticks = new Map<string, Tick>();
    const visit = (item: GridItem): Tick => {
        const own = selected.has(item.node.ref);
        let all = own;
        let none = !own;

        for (const child of item.subRows) {
            const tick = visit(child);
            all = all && tick === "all";
            none = none && tick === "none";
        }

        const tick: Tick = all ? "all" : none ? "none" : "some";
        ticks.set(item.node.key, tick);
        return tick;
    };

    for (const item of items) {
        visit(item);
    }

    return ticks;
}

/** The item's ref and the refs of every row under it, as loaded. */
export function refsBelow(item: GridItem): string[] {
    const refs = [item.node.ref];

    for (const child of item.subRows) {
        refs.push(...refsBelow(child));
    }

    return refs;
}

/** The selection after a tick on a row: a row that is all ticked clears with its rows, any other row ticks them all. */
export function toggledSelection(selected: ReadonlySet<string>, item: GridItem, tick: Tick): Set<string> {
    const next = new Set(selected);

    for (const ref of refsBelow(item)) {
        if (tick === "all") {
            next.delete(ref);
        } else {
            next.add(ref);
        }
    }

    return next;
}

/** Where a dragged row lands on a row: above it, under it as a child, or below it. */
export type DropZone = "before" | "into" | "after";

/** The zone of a pointer at `y` over a row: the top quarter is above, the bottom quarter below, the rest is into. */
export function zoneAt(y: number, top: number, height: number): DropZone {
    const at = height <= 0 ? 0.5 : (y - top) / height;
    return at < 0.25 ? "before" : at > 0.75 ? "after" : "into";
}

/**
 * One `move` of the store. `parent` is there so a rank never keeps an old parent by accident; it is left out only between
 * two roots of the outline, whose parents may sit outside the project and stay as they are.
 */
export interface GridMove {
    ref: string;
    parent?: string | null;
    before?: string;
    after?: string;
}

/**
 * The move a drop of `moving` on `target` asks for, or undefined when the drop is refused here: onto itself or a row
 * under it, beside a member of a handoff (its place is a slot, not the rank). Into a row puts it after the row's
 * last child; below an open row with children puts it first under that row.
 */
export function dropMove(
    moving: GridItem,
    target: GridItem,
    zone: DropZone,
    targetOpen: boolean
): GridMove | undefined {
    const from = moving.node;
    const onto = target.node;

    if (from.ref === onto.ref || onto.key.startsWith(`${from.key}>`) || from.via === "member") {
        return undefined;
    }

    const children = target.subRows.filter((child) => child.node.via === "parent" && child.node.ref !== from.ref);

    if (zone === "into") {
        const last = children.at(-1);
        return last === undefined
            ? { ref: from.ref, parent: onto.ref }
            : { ref: from.ref, parent: onto.ref, after: last.node.ref };
    }

    if (onto.via === "member") {
        return undefined;
    }

    if (zone === "after" && targetOpen && children.length > 0) {
        return { ref: from.ref, parent: onto.ref, before: children[0].node.ref };
    }

    const parent = besideParent(from, onto);
    const placed = parent === undefined ? { ref: from.ref } : { ref: from.ref, parent };
    return zone === "before" ? { ...placed, before: onto.ref } : { ...placed, after: onto.ref };
}

/** The longest whole ref the ref column holds: a task of a handoff, "h_5clob2jn:t12". */
const REF_MAX = 14;

/**
 * The ref a row shows, never cut: the slot alone for a task under its handoff in the tree ("t1") and for a task whose
 * slot is a long name ("h_ziwk6xhv:prometheus-unit" shows "prometheus-unit"), the whole ref anywhere else. The row
 * gives the whole ref as the title of a slot.
 */
export function refLabel(node: OutlineNode, mode: "tree" | "list"): string {
    const colon = node.ref.indexOf(":");
    const slot = node.slot ?? (colon < 0 ? undefined : node.ref.slice(colon + 1));

    if (slot !== undefined && ((mode === "tree" && node.via === "member") || node.ref.length > REF_MAX)) {
        return slot;
    }

    return node.ref;
}

/** The longest ref the rows show, in characters. The ref column is that wide, so no ref is cut. */
export function refChars(nodes: readonly OutlineNode[], mode: "tree" | "list"): number {
    let longest = 0;

    for (const node of nodes) {
        longest = Math.max(longest, refLabel(node, mode).length);
    }

    return longest;
}

/**
 * The move that takes a row one place up (-1) or down (1) among its siblings, the plan children of the same row (or the
 * roots), placed as a drop beside the neighbour would place it. Undefined at the end of the run, for a member of a
 * handoff (its place there is its slot) and for a key the tree does not hold.
 */
export function stepMove(items: readonly GridItem[], key: string, step: -1 | 1): GridMove | undefined {
    const level = levelOf(items, key);
    const item = level?.find((entry) => entry.node.key === key);

    if (level === undefined || item === undefined || item.node.via === "member") {
        return undefined;
    }

    const siblings = level.filter((entry) => entry.node.via !== "member");
    const next = siblings[siblings.indexOf(item) + step];

    if (next === undefined) {
        return undefined;
    }

    const parent = besideParent(item.node, next.node);
    const placed = parent === undefined ? { ref: item.node.ref } : { ref: item.node.ref, parent };
    return step < 0 ? { ...placed, before: next.node.ref } : { ...placed, after: next.node.ref };
}

/** The list of rows that holds the row with this key: the roots, or the rows under one row. */
function levelOf(items: readonly GridItem[], key: string): readonly GridItem[] | undefined {
    for (const item of items) {
        if (item.node.key === key) {
            return items;
        }

        const below = levelOf(item.subRows, key);

        if (below !== undefined) {
            return below;
        }
    }

    return undefined;
}

/**
 * The parent a move beside `onto` sends. The outline names a row's plan parent only as `above`; a root of the outline
 * may have a parent outside the project, so a root beside a root keeps its own (undefined), and any other row beside
 * a root goes to the top (null).
 */
function besideParent(from: OutlineNode, onto: OutlineNode): string | null | undefined {
    if (onto.via !== "root") {
        return onto.above;
    }

    return from.via === "root" ? undefined : null;
}

/** The sort of the URL (`due`, `-due`) as the table's sorting state. A name that is no column sorts nothing. */
export function sortingOf(sort: string | undefined): { id: GridColumn; desc: boolean }[] {
    if (sort === undefined) {
        return [];
    }

    const desc = sort.startsWith("-");
    const id = desc ? sort.slice(1) : sort;
    const column = GRID_COLUMNS.find((name) => name === id);
    return column === undefined ? [] : [{ id: column, desc }];
}

/** The URL's sort for the table's sorting state. */
export function sortParam(sorting: readonly { id: string; desc: boolean }[]): string | undefined {
    const first = sorting[0];
    return first === undefined ? undefined : `${first.desc ? "-" : ""}${first.id}`;
}

/** The next sort of a press on a column's name: up, then down, then the outline's own order. */
export function nextSort(sort: string | undefined, column: GridColumn): string | undefined {
    if (sort === column) {
        return `-${column}`;
    }

    return sort === `-${column}` ? undefined : column;
}

/** The title is the row's name: it never hides. */
export const FIXED_COLUMNS: readonly GridColumn[] = ["title"];

/** The visible columns after a person shows or hides one. A shown column comes back at the end. */
export function toggledColumns(columns: readonly GridColumn[], column: GridColumn, show: boolean): GridColumn[] {
    if (FIXED_COLUMNS.includes(column)) {
        return [...columns];
    }

    const rest = columns.filter((name) => name !== column);
    return show ? [...rest, column] : rest;
}

/** The visible columns with one moved a place earlier (-1) or later (1). At an end it stays. */
export function movedColumns(columns: readonly GridColumn[], column: GridColumn, by: -1 | 1): GridColumn[] {
    const at = columns.indexOf(column);
    const to = at + by;

    if (at < 0 || to < 0 || to >= columns.length) {
        return [...columns];
    }

    const next = [...columns];
    [next[at], next[to]] = [next[to], next[at]];
    return next;
}
