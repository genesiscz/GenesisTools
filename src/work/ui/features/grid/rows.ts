/**
 * The pure part of the grid: the outline's flat pre-order list as table rows, the open set, the tick of a parent,
 * the move a drop asks for, and the column list of the settings. No React here, so the test reads it directly.
 */

import { dayKey, daysFrom } from "@app/work/ui/lib/dates";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { GRID_COLUMNS } from "@app/work/ui/lib/settings";
import { TIME_DEFAULTS, timeVerdict } from "@app/work/ui/lib/time-tone";
import { SafeJSON } from "@genesiscz/utils/json";
import { type ItemState, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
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

/** A row of the table model. A group header holds its rows under it, and its `original` is only the first item of them. */
interface ModelRow<Self> {
    id: string;
    original: GridItem;
    subRows: Self[];
    getIsGrouped: () => boolean;
}

/** The item rows of a model, in the order of the page, also the ones under a folded group. */
export function itemRows<T extends ModelRow<T>>(rows: readonly T[]): T[] {
    return rows.flatMap((row) => (row.getIsGrouped() ? itemRows(row.subRows) : [row]));
}

/** The ids of the group headers over the item with this key, outermost first; null when no row holds it. */
export function groupsAbove<T extends ModelRow<T>>(rows: readonly T[], key: string): string[] | null {
    for (const row of rows) {
        if (!row.getIsGrouped()) {
            if (row.original.node.key === key) {
                return [];
            }

            continue;
        }

        const below = groupsAbove(row.subRows, key);

        if (below !== null) {
            return [row.id, ...below];
        }
    }

    return null;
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
    const refs: string[] = [];
    const stack = [item];

    for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
        refs.push(next.node.ref);

        for (let index = next.subRows.length - 1; index >= 0; index--) {
            stack.push(next.subRows[index]);
        }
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

export interface SortKey {
    id: GridColumn;
    desc: boolean;
}

/**
 * The sort of the URL (`-severity,due`) as the table's sorting state, first key first. A name that is no column, and a
 * column named twice, sort nothing.
 */
export function sortingOf(sort: string | undefined): SortKey[] {
    if (sort === undefined) {
        return [];
    }

    const keys: SortKey[] = [];

    for (const part of sort.split(",")) {
        const word = part.trim();
        const desc = word.startsWith("-");
        const id = desc ? word.slice(1) : word;
        const column = GRID_COLUMNS.find((name) => name === id);

        if (column !== undefined && !keys.some((key) => key.id === column)) {
            keys.push({ id: column, desc });
        }
    }

    return keys;
}

/** The URL's sort for the table's sorting state. */
export function sortParam(sorting: readonly { id: string; desc: boolean }[]): string | undefined {
    return sorting.length === 0 ? undefined : sorting.map((key) => `${key.desc ? "-" : ""}${key.id}`).join(",");
}

/** The columns whose first press sorts newest or largest first: "what changed" is why a person sorts by them (W3-14). */
export const DOWN_FIRST: readonly GridColumn[] = ["updated", "created", "closed", "stateSince", "estimate", "hours"];

/**
 * The next sort of a press on a column's name. A plain press makes the column the only key and turns it: its first
 * way (down for the date and size columns, else up), the other way, then the outline's own order. With `add`
 * (Shift) the column turns the same way as one key among the others, and leaves the list on its third press.
 */
export function nextSort(sort: string | undefined, column: GridColumn, add = false): string | undefined {
    const keys = sortingOf(sort);
    const at = keys.findIndex((key) => key.id === column);
    const firstDesc = DOWN_FIRST.includes(column);
    const current = keys[at];
    const turned: SortKey | undefined =
        current === undefined
            ? { id: column, desc: firstDesc }
            : current.desc === firstDesc
              ? { id: column, desc: !firstDesc }
              : undefined;

    if (!add) {
        // A press on a column of a sort by several keys starts again from that column alone.
        if (keys.length > 1 && current !== undefined) {
            return sortParam([{ id: column, desc: firstDesc }]);
        }

        return sortParam(turned === undefined ? [] : [turned]);
    }

    const next = [...keys];

    if (at < 0) {
        next.push({ id: column, desc: firstDesc });
    } else if (turned === undefined) {
        next.splice(at, 1);
    } else {
        next[at] = turned;
    }

    return sortParam(next);
}

/** How a sorted head reads its way: "newest first", "A to Z", "low to high". */
export function sortWords(column: GridColumn, desc: boolean): string {
    if (
        column === "updated" ||
        column === "created" ||
        column === "stateSince" ||
        column === "due" ||
        column === "start" ||
        column === "closed" ||
        column === "waitingSince" ||
        column === "snoozedUntil"
    ) {
        return desc ? "newest first" : "oldest first";
    }

    if (
        column === "title" ||
        column === "ref" ||
        column === "worker" ||
        column === "for" ||
        column === "assignee" ||
        column === "tags" ||
        column === "project" ||
        column === "parent"
    ) {
        return desc ? "Z to A" : "A to Z";
    }

    return desc ? "high to low" : "low to high";
}

/** One grid column as the settings keep it: shown or hidden, in its place, with the width a person dragged it to. */
export interface ColumnState {
    id: GridColumn;
    visible: boolean;
    width?: number;
}

function isGridColumn(id: string): id is GridColumn {
    return GRID_COLUMNS.some((name) => name === id);
}

/**
 * Every grid column in its order, from the settings. `columns` is the source; an older store that kept only
 * `gridColumns` (the shown ones) is read from that while `columns` still holds its default. A column the settings
 * do not name yet (a new one) comes at the end, hidden; an unknown id is dropped.
 */
export function columnStates(
    columns: readonly { id: string; visible: boolean; width?: number }[],
    gridColumns: readonly string[],
    defaults: readonly { id: string; visible: boolean }[]
): ColumnState[] {
    const isDefault =
        columns.length === defaults.length &&
        columns.every(
            (column, at) =>
                column.id === defaults[at]?.id && column.visible === defaults[at]?.visible && column.width === undefined
        );
    const shownDefault = defaults.filter((column) => column.visible).map((column) => column.id);
    const fromOld = isDefault && gridColumns.join(" ") !== shownDefault.join(" ");
    const states: ColumnState[] = [];
    const seen = new Set<string>();

    const source = fromOld
        ? [
              ...gridColumns.map((id) => ({ id, visible: true })),
              ...defaults
                  .filter((column) => !gridColumns.includes(column.id))
                  .map((column) => ({ id: column.id, visible: false })),
          ]
        : columns;

    for (const column of source) {
        if (isGridColumn(column.id) && !seen.has(column.id)) {
            seen.add(column.id);
            const width = "width" in column && typeof column.width === "number" ? column.width : undefined;
            states.push(
                width === undefined
                    ? { id: column.id, visible: column.visible }
                    : { id: column.id, visible: column.visible, width }
            );
        }
    }

    for (const id of GRID_COLUMNS) {
        if (!seen.has(id)) {
            states.push({ id, visible: id === "title" });
        }
    }

    // The title is the row's name: it always shows.
    return states.map((column) => (column.id === "title" ? { ...column, visible: true } : column));
}

/** The shown columns, in order. */
export function shownColumns(states: readonly ColumnState[]): GridColumn[] {
    return states.filter((column) => column.visible).map((column) => column.id);
}

/** The states with one column shown or hidden. A column shown again keeps its place. */
export function withVisible(states: readonly ColumnState[], id: GridColumn, visible: boolean): ColumnState[] {
    return states.map((column) => (column.id === id && !FIXED_COLUMNS.includes(id) ? { ...column, visible } : column));
}

/** The states with one column put before another (a header dropped on a header), or at the end. */
export function withMoved(
    states: readonly ColumnState[],
    id: GridColumn,
    before: GridColumn | undefined
): ColumnState[] {
    const moving = states.find((column) => column.id === id);

    if (moving === undefined || id === before) {
        return [...states];
    }

    const rest = states.filter((column) => column.id !== id);
    const at = before === undefined ? -1 : rest.findIndex((column) => column.id === before);
    rest.splice(at < 0 ? rest.length : at, 0, moving);
    return rest;
}

/**
 * The states with one column one shown place earlier (-1) or later (1), passing over the hidden ones. `within` names the
 * columns a step counts, when some shown ones stand in a fixed place.
 */
export function withStep(
    states: readonly ColumnState[],
    id: GridColumn,
    by: -1 | 1,
    within?: readonly GridColumn[]
): ColumnState[] {
    const shown = within ?? shownColumns(states);
    const at = shown.indexOf(id);
    const other = shown[at + by];

    if (at < 0 || other === undefined) {
        return [...states];
    }

    return by < 0 ? withMoved(states, id, other) : withMoved(states, other, id);
}

/** The least and the most a dragged column may be, in px. */
export const COLUMN_MIN_PX = 40;
export const COLUMN_MAX_PX = 800;

/** The states with one column's width set; undefined takes the default back. */
export function withWidth(states: readonly ColumnState[], id: GridColumn, width: number | undefined): ColumnState[] {
    return states.map((column) => {
        if (column.id !== id) {
            return column;
        }

        if (width === undefined) {
            return { id: column.id, visible: column.visible };
        }

        return { ...column, width: Math.round(Math.min(COLUMN_MAX_PX, Math.max(COLUMN_MIN_PX, width))) };
    });
}

/**
 * The group of a due day: "overdue", "today", "week", "later", "past" (closed, its day gone) or "" (none). Late and due
 * today are the shared verdict's (`timeVerdict`), so a group and the tone of the day in its rows agree.
 */
export function dueBucket(due: string | undefined, state: ItemState, now: Date = new Date()): string {
    if (due === undefined) {
        return "";
    }

    const verdict = timeVerdict({ kind: "due", at: due, state, options: TIME_DEFAULTS, now });

    if (verdict.status === "overdue" || verdict.status === "today") {
        return verdict.status;
    }

    const ahead = daysFrom(due, now);

    if (ahead === undefined) {
        return "";
    }

    return ahead < 0 ? "past" : ahead === 0 ? "today" : ahead <= 7 ? "week" : "later";
}

/** The group of an estimate in hours: "hour", "half" (up to 4 h), "day" (up to 8 h), "days" (up to 24 h), "more" or "" (none). */
export function estimateBucket(hours: number | undefined): string {
    if (hours === undefined || !Number.isFinite(hours) || hours <= 0) {
        return "";
    }

    return hours <= 1 ? "hour" : hours <= 4 ? "half" : hours <= 8 ? "day" : hours <= 24 ? "days" : "more";
}

/** The order of the bucket groups (severity, due day, last change, estimate): most urgent or nearest first, "no value" last. */
const BUCKET_ORDER: Record<string, readonly string[]> = {
    severity: [...SEVERITIES, ""],
    due: ["overdue", "today", "week", "later", "past", ""],
    updated: ["today", "week", "older"],
    estimate: ["hour", "half", "day", "days", "more", ""],
};

/** Items in the order of their bucket in `column`, so its groups come in that order (first seen is first drawn). */
export function inBucketOrder<T>(items: readonly T[], column: string, bucketOf: (item: T) => string): T[] {
    const order = BUCKET_ORDER[column];

    if (order === undefined) {
        return [...items];
    }

    const rank = (item: T) => {
        const at = order.indexOf(bucketOf(item));
        return at < 0 ? order.length : at;
    };
    return items
        .map((item, at) => ({ item, at, rank: rank(item) }))
        .sort((a, b) => a.rank - b.rank || a.at - b.at)
        .map((entry) => entry.item);
}

/** The group of the last change: "today", "week" or "older". */
export function updatedBucket(ts: string, now: Date = new Date()): string {
    const at = new Date(ts);

    if (Number.isNaN(at.getTime())) {
        return "older";
    }

    const today = dayKey(now);
    const weekAgo = dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7));
    const day = dayKey(at);
    return day >= today ? "today" : day > weekAgo ? "week" : "older";
}

/** The plan parent lives with the one path of an item (`components/item-path.ts`); the grid's callers read it here. */
export { parentOf } from "@app/work/ui/components/item-path";

/** The whole days since a time, at least 0. */
export function daysSince(ts: string, now: Date = new Date()): number {
    const at = new Date(ts).getTime();
    return Number.isNaN(at) ? 0 : Math.max(0, Math.floor((now.getTime() - at) / 86_400_000));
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

/**
 * The toolbar's count, "3 of 12 items". The total comes from a read of its own, so its limit can cut it while the
 * shown rows are whole: a cut total is a lower bound and says so ("3 of 5000+ items").
 */
export function itemCountWords(count: number, total: number | undefined, totalCut: boolean): string {
    const whole = total !== undefined && total > count ? total : undefined;
    const words = whole === undefined ? `${count}` : `${count} of ${whole}${totalCut ? "+" : ""}`;
    return `${words} ${(whole ?? count) === 1 && !(whole !== undefined && totalCut) ? "item" : "items"}`;
}

/** The snoozed items the read leaves out until their day (w_5ijkz4x5), in words. A cut read counts a lower bound. */
export function snoozedWords(count: number, cut: boolean): string {
    if (cut) {
        return `At least ${count} snoozed ${count === 1 ? "item is hidden until its" : "items are hidden until their"} day.`;
    }

    return count === 1
        ? "One snoozed item is hidden until its day."
        : `${count} snoozed items are hidden until their day.`;
}
