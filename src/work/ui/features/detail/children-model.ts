/**
 * The tree under the Children heading of an item: every level below it as nested rows, the levels a person asked to
 * see open, the closed rows hidden on request, and a find over titles and refs. Pure: the block only draws it.
 */
import { CHILD_LEVELS, type ChildLevels } from "@app/work/ui/lib/settings";
import { formatCount } from "@genesiscz/utils/format";
import { type ItemState, isOpenState } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { type Progress, progressOf } from "./model";

/** What the tree reads of a node of an item's outline (the item itself is its first node, at depth 0). */
export type TreeNode = Pick<OutlineNode, "key" | "ref" | "title" | "depth" | "above" | "via" | "rollup"> & {
    state: ItemState;
    slot?: string;
};

export interface ChildRow {
    key: string;
    ref: string;
    title: string;
    state: ItemState;
    /** 1 for a child of the item, 2 for a child of a child. */
    level: number;
    /** The ref of the row it hangs under; the item itself for level 1. */
    above: string;
    /** A slot of a handoff: it keeps its slot order, so nothing moves it. */
    member: boolean;
    slot?: string;
    /** How many rows hang right under it, after the hidden ones are taken out. */
    below: number;
    /** Its rows show. */
    open: boolean;
    /** It shows only as the way to a found row. */
    path: boolean;
    /** How far the work below it is; null when nothing hangs below it. */
    progress: Progress | null;
    /** The rows under it, when it is open. */
    rows: ChildRow[];
}

export interface ChildTreeQuery {
    levels: ChildLevels;
    /** Done and dropped rows show. */
    closed: boolean;
    /** Words to find in a title or a ref. With none, the tree shows by its levels. */
    find: string;
    /** The rows a person opened or folded by hand, by key. */
    opened: Readonly<Record<string, boolean>>;
}

export interface ChildTree {
    rows: ChildRow[];
    /** How many levels hang below the item. */
    deep: number;
    /** How many rows the find matched; null without a find. */
    found: number | null;
    /** The closed rows that the closed switch hides. */
    hiddenClosed: number;
}

/** How many levels hang below the item of an outline. */
export function levelsBelow(nodes: readonly Pick<TreeNode, "depth">[]): number {
    return nodes.reduce((deep, node) => Math.max(deep, node.depth), 0);
}

/**
 * The level choices of a tree this deep: each level but the last one (three at most), then "all". A tree of one
 * level has nothing to choose.
 */
export function levelChoices(deep: number): ChildLevels[] {
    if (deep < 2) {
        return [];
    }

    return [...CHILD_LEVELS.filter((level) => level !== "all" && level < deep), "all"];
}

/** The choice that reads as picked: a saved number that reaches the last level is "all". */
export function levelChoice(saved: ChildLevels, deep: number): ChildLevels {
    return saved === "all" || saved >= deep ? "all" : saved;
}

function findWords(find: string): string[] {
    return find
        .toLowerCase()
        .split(/\s+/)
        .filter((word) => word.length > 0);
}

interface Branch {
    node: TreeNode;
    hit: boolean;
    /** It shows: always without a find; with one, when it or a row below it was found. */
    keep: boolean;
    kids: Branch[];
}

/**
 * The rows below an item as a tree. A closed row with nothing open below it leaves when closed rows are hidden. A
 * find keeps every found row with the rows above it, whatever the levels say; without one a row is open when a
 * person opened it, or when its level is inside the asked levels.
 */
export function childTree(nodes: readonly TreeNode[], query: ChildTreeQuery): ChildTree {
    const under = nodes.filter((node) => node.depth > 0);
    const shown = under.filter((node) => query.closed || isOpenState(node.state) || node.rollup.open > 0);
    const words = findWords(query.find);
    const finding = words.length > 0;
    const tops: Branch[] = [];
    const trail: Branch[] = [];
    let found = 0;

    for (const node of shown) {
        const text = `${node.title} ${node.ref}`.toLowerCase();
        const hit = finding && words.every((word) => text.includes(word));
        const branch: Branch = { node, hit, keep: !finding || hit, kids: [] };
        trail.length = Math.min(trail.length, node.depth - 1);
        const parent = trail.at(-1);

        if (parent === undefined) {
            tops.push(branch);
        } else {
            parent.kids.push(branch);
        }

        if (hit) {
            found++;

            for (const above of trail) {
                above.keep = true;
            }
        }

        trail.push(branch);
    }

    const opens = (node: TreeNode): boolean =>
        query.opened[node.key] ?? (query.levels === "all" || node.depth < query.levels);
    const rowOf = ({ node, hit, kids }: Branch): ChildRow => {
        const kept = kids.filter((kid) => kid.keep);
        const open = kept.length > 0 && (finding || opens(node));

        return {
            key: node.key,
            ref: node.ref,
            title: node.title,
            state: node.state,
            level: node.depth,
            above: node.above ?? "",
            member: node.via === "member",
            ...(node.slot !== undefined ? { slot: node.slot } : {}),
            below: kept.length,
            open,
            path: finding && !hit,
            progress: progressOf(node.rollup),
            rows: open ? kept.map(rowOf) : [],
        };
    };

    return {
        rows: tops.filter((top) => top.keep).map(rowOf),
        deep: levelsBelow(nodes),
        found: finding ? found : null,
        hiddenClosed: under.length - shown.length,
    };
}

/** The children of one row in the store's order (no slots of a handoff): a move among them names its neighbour. */
export function siblingRefs(nodes: readonly TreeNode[], above: string): string[] {
    return nodes.filter((node) => node.above === above && node.via !== "member").map((node) => node.ref);
}

/**
 * The line beside the bar: how many items hang below at how many levels, and how many of them are closed. The
 * heading counts the direct children; this counts every level, and says so. The levels are not known until the
 * tree is read.
 */
export function belowWords(progress: Progress, deep: number | undefined): string {
    const where = deep === undefined ? "all levels" : formatCount(deep, "level");
    const dropped = progress.closed - progress.done;
    const closed =
        progress.closed === 0
            ? "none closed"
            : dropped === 0
              ? `${progress.done} done`
              : `${progress.closed} closed (${dropped} dropped)`;

    return `${formatCount(progress.total, "item")} in ${where} · ${closed}`;
}

/** The address keys of the Children block's find: its words, and the item whose block they belong to. */
const FIND_KEY = "childFind";
const FIND_OF_KEY = "childFindOf";

/**
 * The find of `ref`'s Children block that the address keeps; "" when it keeps none, or one of another item (a row
 * opened from the block drops it, so Back to the parent finds it again). A find of digits only comes back as a number.
 */
export function childFindOf(search: Record<string, unknown>, ref: string): string {
    const text = search[FIND_KEY];

    if (search[FIND_OF_KEY] !== ref) {
        return "";
    }

    return typeof text === "string" ? text : typeof text === "number" ? String(text) : "";
}

/** The address with the find of `ref`'s Children block in it; an empty find takes both keys out. */
export function withChildFind(search: Record<string, unknown>, ref: string, text: string): Record<string, unknown> {
    const next: Record<string, unknown> = { ...search };
    delete next[FIND_KEY];
    delete next[FIND_OF_KEY];
    return text === "" ? next : { ...next, [FIND_KEY]: text, [FIND_OF_KEY]: ref };
}
