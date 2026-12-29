/**
 * The board's pure half: the column and the swimlane of each item in the outline, the order inside a column, the
 * store's verb for a move between two state columns, and the rank a drop shows before the reply is here.
 */

import { type PathStep, pathSteps } from "@app/work/ui/components/item-path";
import { dueBucket } from "@app/work/ui/features/grid/rows";
import type { StateVerb } from "@app/work/ui/lib/hooks";
import type { BoardLane, WorkGroup } from "@app/work/ui/lib/search";
import { rankBetween } from "@genesiscz/utils/work/model/rank";
import { ITEM_STATES, ITEM_TYPES, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode, OutlineResult } from "@genesiscz/utils/work/tree";

export const BOARD_GROUPS = ["state", "type", "severity", "worker", "due"] as const;
export type BoardGroup = (typeof BOARD_GROUPS)[number];

/** The column and the swimlane of an item that has no value for them: no severity, no worker, no parent. */
export const NO_VALUE = "";

/** The board has no column per parent: the URL's "parent" group (the list's heads) shows the state columns. */
export function boardGroupOf(group: WorkGroup | undefined): BoardGroup {
    return group === "type" || group === "severity" || group === "worker" || group === "due" ? group : "state";
}

export interface BoardCard {
    node: OutlineNode;
    /** The titles of the items above it, top first, without the item the board is opened under. */
    path: PathStep[];
    /**
     * Its swimlane: by parent, the ref of its top-level parent (its own ref when it is one); by a field, its value;
     * NO_VALUE when it has none.
     */
    band: string;
}

export interface BoardColumn {
    id: string;
    cards: BoardCard[];
}

export interface BoardBand {
    id: string;
    /** The top-level parent; absent for the band of the items that hang under nothing. */
    node?: OutlineNode;
    /** The words of a band of a field's value (a worker, a severity, a project, a tag). */
    label?: string;
}

export interface BoardModel {
    columns: BoardColumn[];
    /** Items the board leaves out because they hold other work (`holdsWork`), when the options say so. */
    hidden: number;
    /** The same items by the column they would stand in, so a lane head can say how many of its items are left out. */
    hiddenIn: ReadonlyMap<string, number>;
    /** Null when the board has no swimlanes. A band of a field's value carries its words in `label`. */
    bands: BoardBand[] | null;
    /** How many items the board shows. */
    count: number;
}

export interface BoardOptions {
    group: BoardGroup;
    lanes: BoardLane;
    /** The item the board is opened under: it is not a card, and it is left out of every path. */
    root?: string;
    /** Leave out the epics, features and handoffs that hold other work; they still name the paths and the swimlanes. */
    hideContainers?: boolean;
}

/** The types that can hold other work. */
export const CONTAINER_TYPES: readonly string[] = ["epic", "feature", "handoff"];

/**
 * An epic, a feature or a handoff with work under it. In a state lane it would stand beside its own tasks, so the board
 * leaves it out unless asked (W1-22). One with nothing under it is work itself and stands in its lane, so the lanes
 * count what the list counts (W-04).
 */
export function holdsWork(node: Pick<OutlineNode, "type" | "children" | "rollup">): boolean {
    return CONTAINER_TYPES.includes(node.type) && (node.children > 0 || node.rollup.total > 0);
}

interface GroupSpec {
    valueOf: (node: OutlineNode) => string;
    /** The columns in their order. */
    order: readonly string[];
    /** A column of `order` stays when no item is in it, so it can take a drop. */
    keepEmpty: boolean;
    /** Values no drop leads into: such a column shows only while an item is in it. */
    onlyPresent?: readonly string[];
}

const GROUP_SPECS: Record<BoardGroup, GroupSpec> = {
    // Only an agent's finish makes an item fixed, so an empty Fixed column could take no drop.
    state: { valueOf: (node) => node.state, order: ITEM_STATES, keepEmpty: true, onlyPresent: ["fixed"] },
    type: { valueOf: (node) => node.type, order: ITEM_TYPES, keepEmpty: false },
    severity: { valueOf: (node) => node.severity ?? NO_VALUE, order: [...SEVERITIES, NO_VALUE], keepEmpty: true },
    worker: { valueOf: (node) => node.worker ?? NO_VALUE, order: [NO_VALUE], keepEmpty: true },
    // The due buckets of the list (M2-11): a drop cannot pick a day, so these columns only show.
    due: {
        valueOf: (node) => dueBucket(node.due, node.state),
        order: ["overdue", "today", "week", "later", "past", NO_VALUE],
        keepEmpty: false,
    },
};

/** The swimlane of a card on a board whose lanes are a field: the value, or NO_VALUE. */
function laneValue(node: OutlineNode, lanes: Exclude<BoardLane, "none" | "parent">): string {
    switch (lanes) {
        case "worker":
            return node.worker ?? NO_VALUE;
        case "severity":
            return node.severity ?? NO_VALUE;
        case "project":
            return node.project;
        case "tag":
            return node.tags[0]?.toLowerCase() ?? NO_VALUE;
    }
}

const LANE_NONE: Record<Exclude<BoardLane, "none" | "parent">, string> = {
    worker: "Nobody",
    severity: "Not judged",
    project: "No project",
    tag: "No tag",
};

/** The bands of a field: severities in their order, other values by name; the band of no value is last. */
function valueBands(cards: readonly BoardCard[], lanes: Exclude<BoardLane, "none" | "parent">): BoardBand[] {
    const ids = [...new Set(cards.map((card) => card.band))];
    const rank = (id: string): number => {
        if (id === NO_VALUE) {
            return Number.POSITIVE_INFINITY;
        }

        const at = lanes === "severity" ? (SEVERITIES as readonly string[]).indexOf(id) : -1;
        return at >= 0 ? at : SEVERITIES.length;
    };

    return ids
        .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
        .map((id) => ({ id, label: id === NO_VALUE ? LANE_NONE[lanes] : id }));
}

export function columnOf(node: OutlineNode, group: BoardGroup): string {
    return GROUP_SPECS[group].valueOf(node);
}

/**
 * The columns of a group in their order. A value the store's lists do not know (a new state) gets its own column
 * after the known ones, so it shows without a change here; the column of no value stays last.
 */
export function columnIds(group: BoardGroup, present: ReadonlySet<string>): string[] {
    const spec = GROUP_SPECS[group];
    const kept = spec.order.filter(
        (value) => present.has(value) || (spec.keepEmpty && spec.onlyPresent?.includes(value) !== true)
    );
    const extra = [...present].filter((value) => !spec.order.includes(value)).sort();
    const last = kept.includes(NO_VALUE) ? [NO_VALUE] : [];
    return [...kept.filter((value) => value !== NO_VALUE), ...extra, ...last];
}

/** The manual order: rank keys compare as plain strings; an item without a rank goes last. */
export function compareRank(a: OutlineNode, b: OutlineNode): number {
    if (a.rank !== b.rank) {
        if (a.rank === undefined) {
            return 1;
        }

        if (b.rank === undefined) {
            return -1;
        }

        return a.rank < b.rank ? -1 : 1;
    }

    return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
}

/**
 * The board of an outline: every matching item once (an item that is also a member of a handoff appears twice in
 * the outline), in its column, in rank order, with its path and its swimlane.
 */
export function buildBoard(outline: OutlineResult, options: BoardOptions): BoardModel {
    const byRef = new Map<string, OutlineNode>();
    const position = new Map<string, number>();

    outline.nodes.forEach((node, index) => {
        if (!byRef.has(node.ref)) {
            byRef.set(node.ref, node);
            position.set(node.ref, index);
        }
    });

    const cards: BoardCard[] = [];
    const seen = new Set<string>();
    let hidden = 0;
    const hiddenIn = new Map<string, number>();

    for (const node of outline.nodes) {
        if (!node.match || node.ref === options.root || seen.has(node.ref)) {
            continue;
        }

        seen.add(node.ref);

        if (options.hideContainers === true && holdsWork(node)) {
            hidden++;
            const column = columnOf(node, options.group);
            hiddenIn.set(column, (hiddenIn.get(column) ?? 0) + 1);
            continue;
        }

        const path = pathSteps(node, byRef, options.root);
        const top = path[0];
        const band =
            options.lanes !== "none" && options.lanes !== "parent"
                ? laneValue(node, options.lanes)
                : top !== undefined
                  ? top.ref
                  : node.children > 0
                    ? node.ref
                    : NO_VALUE;
        cards.push({ node, path, band });
    }

    const byColumn = new Map<string, BoardCard[]>();

    for (const card of cards) {
        const id = columnOf(card.node, options.group);
        const bucket = byColumn.get(id);

        if (bucket === undefined) {
            byColumn.set(id, [card]);
        } else {
            bucket.push(card);
        }
    }

    const columns = columnIds(options.group, new Set(byColumn.keys())).map((id) => ({
        id,
        cards: (byColumn.get(id) ?? []).sort((a, b) => compareRank(a.node, b.node)),
    }));

    return {
        columns,
        bands:
            options.lanes === "none"
                ? null
                : options.lanes === "parent"
                  ? bandsOf(cards, byRef, position)
                  : valueBands(cards, options.lanes),
        count: cards.length,
        hidden,
        hiddenIn,
    };
}

/** The estimate of a column: the cards' own estimates in hours (a parent's rollup would count its children twice). */
export function estimateOf(cards: readonly BoardCard[]): number {
    return cards.reduce((sum, card) => sum + (card.node.estimate ?? 0), 0);
}

/**
 * The words after a column's title: its count, the limit it has, the hours it holds, the closed items it hides. The
 * parents a lane leaves out are a glyph and a count beside the head, so these words stay short enough to read whole.
 */
export function columnCount(column: { cards: number; hours: number; limit?: number; hiddenClosed?: number }): string {
    const parts = [column.limit === undefined ? String(column.cards) : `${column.cards}/${column.limit}`];

    if (column.hours > 0) {
        parts.push(`${Number.isInteger(column.hours) ? column.hours : Number(column.hours.toFixed(1))} h`);
    }

    if (column.hiddenClosed !== undefined && column.hiddenClosed > 0) {
        parts.push(`${column.hiddenClosed} hidden`);
    }

    return parts.join(" · ");
}

/** The swimlanes in the order of their parents in the tree; the band of the items under nothing is last. */
function bandsOf(
    cards: readonly BoardCard[],
    byRef: ReadonlyMap<string, OutlineNode>,
    position: ReadonlyMap<string, number>
): BoardBand[] {
    const ids = [...new Set(cards.map((card) => card.band))];
    const at = (id: string): number => (id === NO_VALUE ? Number.POSITIVE_INFINITY : (position.get(id) ?? 0));
    return ids.sort((a, b) => at(a) - at(b)).map((id) => (id === NO_VALUE ? { id } : { id, node: byRef.get(id) }));
}

/** The verb of the store that makes this state into that one, by the target column; the store decides the rest. */
const VERB_INTO: Partial<Record<string, StateVerb>> = {
    active: "claim",
    done: "finish",
    dropped: "drop",
    reopened: "reopen",
};

/**
 * The verb for a drop from one state column into another. Into "open" it is release for an active item and accept
 * for every other (the store refuses what accept cannot change). Null: no verb leads into that state.
 */
export function stateVerbFor(from: string, to: string): StateVerb | null {
    if (to === "open") {
        return from === "active" ? "release" : "accept";
    }

    // A fixed item waits for the owner: into done it is the confirm, which keeps the agent's proof.
    if (from === "fixed" && to === "done") {
        return "confirm";
    }

    return VERB_INTO[to] ?? null;
}

/** The verbs that need words before they run: the proof of a finish, the reason of a drop or a reopen. */
export type TextVerb = Extract<StateVerb, "finish" | "drop" | "reopen">;

export function asksText(verb: StateVerb): verb is TextVerb {
    return verb === "finish" || verb === "drop" || verb === "reopen";
}

/**
 * The store's place for a card dropped between two neighbours of a column: after the one above it, before the one
 * below it.
 */
export function storeSlot(
    above: OutlineNode | undefined,
    below: OutlineNode | undefined
): { after?: string; before?: string } {
    return {
        ...(above !== undefined ? { after: above.ref } : {}),
        ...(below !== undefined ? { before: below.ref } : {}),
    };
}

/** The rank the store will give between two neighbours, or undefined when a neighbour has none to compare. */
export function rankForSlot(above: OutlineNode | undefined, below: OutlineNode | undefined): string | undefined {
    if ((above !== undefined && above.rank === undefined) || (below !== undefined && below.rank === undefined)) {
        return undefined;
    }

    if (above?.rank !== undefined && below?.rank !== undefined && above.rank >= below.rank) {
        return undefined;
    }

    return rankBetween(above?.rank, below?.rank);
}

/** The outline with one item at a new rank, so a column shows the new order before the reply. */
export function withRank(outline: OutlineResult, ref: string, rank: string): OutlineResult {
    return { ...outline, nodes: outline.nodes.map((node) => (node.ref === ref ? { ...node, rank } : node)) };
}

/**
 * A write the store took without changing anything: a dry run that would be a no-op, or a reply whose receipt
 * lists no change. The board treats it as a refusal. A write to the old handoff store (a member's release) lists no
 * journal change and still changed something.
 */
export function changedNothing(reply: { data: unknown; receipt?: { changes: readonly number[] } }): boolean {
    const data = reply.data;

    if (typeof data === "object" && data !== null && "noop" in data && data.noop === true) {
        return true;
    }

    const legacy = typeof data === "object" && data !== null && "legacy" in data ? data.legacy : undefined;

    if (Array.isArray(legacy) && legacy.length > 0) {
        return false;
    }

    return reply.receipt !== undefined && reply.receipt.changes.length === 0;
}

/** A lane as the grid sizes it: folded to its rail, or with no card in it. */
export interface LaneShape {
    folded: boolean;
    empty: boolean;
}

const RAIL_TRACK = "40px";
const EMPTY_TRACK = "168px";
// The floor is a variable: a phone screen needs wider lanes to keep the lane name beside its count.
const OPEN_TRACK = "minmax(var(--board-lane-min, 150px), 1fr)";
const GAP_TRACK = "8px";

/**
 * The board's grid columns. The kit places lane i in column 2i+1, so a gap track stands between each pair. A rail is
 * narrow, an empty column takes less than one with cards, and the others share the rest, so the board fits the pane.
 */
export function boardTracks(lanes: readonly LaneShape[]): string {
    return lanes
        .map((lane) => (lane.folded ? RAIL_TRACK : lane.empty ? EMPTY_TRACK : OPEN_TRACK))
        .join(` ${GAP_TRACK} `);
}

/** Folded as the reader left it in this visit, else as the setting says. */
export function isLaneFolded(id: string, setting: readonly string[], visit: ReadonlyMap<string, boolean>): boolean {
    return visit.get(id) ?? setting.includes(id);
}

/**
 * The refs the board shows, column by column and top to bottom, band by band inside a column when the board has
 * swimlanes; a folded column shows none.
 */
export function visibleRefs(
    columns: readonly BoardColumn[],
    folded: (id: string) => boolean,
    bands: readonly BoardBand[] | null = null
): string[] {
    return columns
        .filter((column) => !folded(column.id))
        .flatMap((column) => {
            const cards =
                bands === null
                    ? column.cards
                    : bands.flatMap((band) => column.cards.filter((card) => card.band === band.id));
            return cards.map((card) => card.node.ref);
        });
}

/** Done and dropped below an item, out of everything below it; null when nothing hangs below it. */
export function progressOf(node: OutlineNode): { closed: number; total: number } | null {
    return node.rollup.total > 0 ? { closed: node.rollup.total - node.rollup.open, total: node.rollup.total } : null;
}
