/**
 * The outline as the views hold it in the query cache: the mapping from the URL's search to the read, the part of
 * the filter that the store does not know, and the changes a write makes to the cached rows before its reply is here.
 * Every function is pure and returns a new result; the nodes it does not touch keep their identity.
 */
import type { WorkInput } from "@app/work/ui/lib/api";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { type ItemState, isOpenState } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode, OutlineResult, Rollup } from "@genesiscz/utils/work/tree";

/** The params of the outline read for a project and the URL's search. */
export function outlineParams(project: string, search: WorkSearch): WorkInput<"outline"> {
    const params: WorkInput<"outline"> = { project };

    if (search.under !== undefined) {
        params.root = search.under;
    }

    if (search.state !== undefined) {
        params.state = search.state;
    }

    if (search.type !== undefined) {
        params.type = search.type;
    }

    // "none" (not judged) is not a store severity, so a filter that holds it is applied here (refineOutline).
    const severities = search.severity?.flatMap((value) => (value === "none" ? [] : [value]));

    if (severities !== undefined && severities.length === search.severity?.length) {
        params.severity = severities;
    }

    if (search.tag !== undefined) {
        params.tag = search.tag;

        if (search.tagMode === "all") {
            params.tagMode = "all";
        }
    }

    if (search.notTag !== undefined) {
        params.notTag = search.notTag;
    }

    if (search.worker !== undefined) {
        params.worker = search.worker;
    }

    if (search.createdBy !== undefined) {
        params.createdBy = search.createdBy;
    }

    if (search.q !== undefined) {
        params.q = search.q;
    }

    if (search.closed === true) {
        params.closed = true;
    }

    if (search.ready !== undefined) {
        params.ready = search.ready;
    }

    if (search.blocked !== undefined) {
        params.blocked = search.blocked;
    }

    // The store matches the wait without case, so every view and the page across projects filter alike.
    if (search.waiting !== undefined) {
        params.waitingFor = search.waiting;
    }

    if (search.assignee !== undefined) {
        params.assignee = search.assignee;
    }

    if (search.about !== undefined) {
        params.about = search.about;
    }

    if (search.snoozed !== undefined) {
        params.snoozed = search.snoozed;
    }

    if (search.waitingDays !== undefined) {
        params.waitingDays = search.waitingDays;
    }

    return params;
}

/**
 * Whether a node's wait matches the wanted values: "any" is any wait, "none" no wait, another value one who without
 * case; several values mean any of them. The store reads the outline by the same rule; a quick view counts with this.
 */
export function waitsFor(node: Pick<OutlineNode, "waiting">, wanted: readonly string[]): boolean {
    const who = node.waiting?.who.toLowerCase();

    return wanted.some((value) => {
        const word = value.toLowerCase();
        return word === "any" ? who !== undefined : word === "none" ? who === undefined : who === word;
    });
}

/** Whether a node's assignee matches the wanted values, by the rule of `waitsFor`; "me" only the store can read. */
export function assignedTo(node: Pick<OutlineNode, "assignee">, wanted: readonly string[]): boolean {
    const who = node.assignee?.toLowerCase();

    return wanted.some((value) => {
        const word = value.toLowerCase();
        return word === "any" ? who !== undefined : word === "none" ? who === undefined : who === word;
    });
}

/** What blocks a node: open items that block it and the MRs, PRs or ADO items recorded on it (block). */
export function blockersOf(node: Pick<OutlineNode, "blockedBy" | "outsideBlockers">): number {
    return node.blockedBy + (node.outsideBlockers ?? 0);
}

/** What blocks an item, in one sentence: "One open item blocks this one", "2 open items and one MR, PR or ADO item block it". */
export function blockedSentence(blockedBy: number, outside: number, what = "this one"): string {
    const parts: string[] = [];

    if (blockedBy > 0) {
        parts.push(blockedBy === 1 ? "one open item" : `${blockedBy} open items`);
    }

    if (outside > 0) {
        parts.push(outside === 1 ? "one outside blocker" : `${outside} outside blockers`);
    }

    const said = parts.join(" and ");
    return `${said.charAt(0).toUpperCase()}${said.slice(1)} ${blockedBy + outside === 1 ? "blocks" : "block"} ${what}`;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An assignee as a person reads it: an agent that assigned itself is stored as its session id, shown by its first part. */
export function assigneeText(who: string): string {
    return SESSION_ID.test(who) ? `session ${who.slice(0, 8)}` : who;
}

/** True when the severity filter holds "none", which only the browser can apply. */
function judgesUnset(search: Pick<WorkSearch, "severity">): boolean {
    return search.severity?.includes("none") === true;
}

function keeps(node: OutlineNode, search: WorkSearch): boolean {
    if (search.for !== undefined && node.for !== search.for) {
        return false;
    }

    if (
        judgesUnset(search) &&
        !search.severity?.some((value) => (value === "none" ? node.severity === undefined : node.severity === value))
    ) {
        return false;
    }

    if (search.dueFrom === undefined && search.dueTo === undefined) {
        return true;
    }

    if (node.due === undefined) {
        return false;
    }

    return (
        (search.dueFrom === undefined || node.due >= search.dueFrom) &&
        (search.dueTo === undefined || node.due <= search.dueTo)
    );
}

/**
 * The part of the filter that the store's outline does not take: who an item is for, the due range, and a severity
 * filter that holds "none". A node that
 * fails stays only as the path to a match below it, with `match: false`, as the store does for its own filters.
 */
export function refineOutline(result: OutlineResult, search: WorkSearch): OutlineResult {
    if (
        search.for === undefined &&
        search.dueFrom === undefined &&
        search.dueTo === undefined &&
        !judgesUnset(search)
    ) {
        return result;
    }

    const kept: OutlineNode[] = [];
    // Read from the end, so everything below a node is judged before the node itself.
    const aliveBelow: boolean[] = [];

    for (let index = result.nodes.length - 1; index >= 0; index--) {
        const node = result.nodes[index];
        const hasMatchBelow = aliveBelow[node.depth + 1] === true;
        aliveBelow[node.depth + 1] = false;
        const own = node.match && keeps(node, search);

        if (!own && !hasMatchBelow) {
            continue;
        }

        aliveBelow[node.depth] = true;
        kept.push(own === node.match ? node : { ...node, match: own });
    }

    return { ...result, nodes: kept.reverse() };
}

/** The index after the last node below `nodes[at]`. */
function blockEnd(nodes: readonly OutlineNode[], at: number): number {
    let end = at + 1;

    while (end < nodes.length && nodes[end].depth > nodes[at].depth) {
        end++;
    }

    return end;
}

/** The index of the node above `nodes[at]`, or -1 for a root. */
function aboveIndex(nodes: readonly OutlineNode[], at: number): number {
    for (let index = at - 1; index >= 0; index--) {
        if (nodes[index].depth < nodes[at].depth) {
            return index;
        }
    }

    return -1;
}

function shiftRollup(rollup: Rollup, by: Rollup, sign: 1 | -1): Rollup {
    const states: Rollup["states"] = { ...rollup.states };

    for (const [state, count] of Object.entries(by.states) as [ItemState, number][]) {
        const next = (states[state] ?? 0) + sign * count;

        if (next > 0) {
            states[state] = next;
        } else {
            delete states[state];
        }
    }

    return { total: rollup.total + sign * by.total, open: rollup.open + sign * by.open, states };
}

/** What a node and everything below it count for the nodes above. */
function weightOf(node: OutlineNode): Rollup {
    const own: Rollup = { total: 1, open: isOpenState(node.state) ? 1 : 0, states: { [node.state]: 1 } };
    return shiftRollup(own, node.rollup, 1);
}

export interface OutlineMove {
    ref: string;
    /** The new parent; null takes the item out; absent keeps the parent. */
    parent?: string | null;
    before?: string;
    after?: string;
    /** A move among siblings: the parent the mover saw them under. The store refuses the move when it is stale. */
    ifParent?: string | null;
}

/**
 * The outline as it reads after a move: the item and everything below it sit under the new parent, at the asked
 * place, and the counts of the old and the new path follow. A move this outline cannot show (the item is only a
 * member of a handoff here, or the new parent is not in the result) leaves it as it is; the read after the write
 * settles it.
 */
export function moveInOutline(result: OutlineResult, move: OutlineMove): OutlineResult {
    const at = result.nodes.findIndex((node) => node.ref === move.ref && node.via !== "member");

    if (at < 0) {
        return result;
    }

    const end = blockEnd(result.nodes, at);
    const block = result.nodes.slice(at, end);
    const head = block[0];
    const target = move.parent === undefined ? head.above : move.parent;
    const rest = [...result.nodes.slice(0, at), ...result.nodes.slice(end)];
    const parentAt = target === null ? -1 : rest.findIndex((node) => node.ref === target);

    if (target !== null && parentAt < 0) {
        return result;
    }

    const weight = weightOf(head);
    // The nodes before `at` did not move, so the old path is read from the same indexes.
    const oldParentAt = at > 0 && head.depth > 0 ? aboveIndex(result.nodes, at) : -1;

    for (let index = oldParentAt, direct = true; index >= 0; index = aboveIndex(rest, index), direct = false) {
        const node = rest[index];
        rest[index] = {
            ...node,
            rollup: shiftRollup(node.rollup, weight, -1),
            children: direct ? node.children - 1 : node.children,
        };
    }

    for (let index = parentAt, direct = true; index >= 0; index = aboveIndex(rest, index), direct = false) {
        const node = rest[index];
        rest[index] = {
            ...node,
            rollup: shiftRollup(node.rollup, weight, 1),
            children: direct ? node.children + 1 : node.children,
        };
    }

    const depth = parentAt < 0 ? 0 : rest[parentAt].depth + 1;
    const from = parentAt + 1;
    const to = parentAt < 0 ? rest.length : blockEnd(rest, parentAt);
    let insertAt = to;
    let placed = false;

    for (let index = from; index < to && !placed; index++) {
        const sibling = rest[index];

        if (sibling.depth !== depth) {
            continue;
        }

        if (move.before !== undefined || move.after !== undefined) {
            if (sibling.ref === move.before) {
                insertAt = index;
                placed = true;
            } else if (sibling.ref === move.after) {
                insertAt = blockEnd(rest, index);
                placed = true;
            }
        } else if (head.rank !== undefined && sibling.rank !== undefined && sibling.rank > head.rank) {
            // No place was asked, so the item keeps its rank and sits where that rank falls.
            insertAt = index;
            placed = true;
        }
    }

    const key = parentAt < 0 ? head.ref : `${rest[parentAt].key}>${head.ref}`;
    const by = depth - head.depth;
    const moved = block.map((node, index): OutlineNode => {
        const next = { ...node, depth: node.depth + by, key: key + node.key.slice(head.key.length) };

        if (index > 0) {
            return next;
        }

        const { parent: _old, ...headNode } = next;
        return {
            ...headNode,
            above: target,
            via: target === null ? "root" : "parent",
            ...(target !== null ? { parent: target } : {}),
        };
    });

    return { ...result, nodes: [...rest.slice(0, insertAt), ...moved, ...rest.slice(insertAt)] };
}

export type OutlinePatch = Partial<
    Pick<OutlineNode, "state" | "title" | "type" | "severity" | "worker" | "assignee" | "start" | "due">
>;

/** The outline with one patch on the named items. A changed state also moves the counts of every node above. */
export function patchOutline(result: OutlineResult, refs: readonly string[], patch: OutlinePatch): OutlineResult {
    const wanted = new Set(refs);
    const nodes = result.nodes.slice();
    const path: number[] = [];
    let changed = false;

    for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];
        path.length = node.depth;

        if (wanted.has(node.ref)) {
            changed = true;
            nodes[index] = { ...node, ...patch };

            if (patch.state !== undefined && patch.state !== node.state) {
                const was: Rollup = { total: 0, open: isOpenState(node.state) ? 1 : 0, states: { [node.state]: 1 } };
                const now: Rollup = { total: 0, open: isOpenState(patch.state) ? 1 : 0, states: { [patch.state]: 1 } };

                for (const above of path) {
                    nodes[above] = {
                        ...nodes[above],
                        rollup: shiftRollup(shiftRollup(nodes[above].rollup, was, -1), now, 1),
                    };
                }
            }
        }

        path.push(index);
    }

    return changed ? { ...result, nodes } : result;
}
