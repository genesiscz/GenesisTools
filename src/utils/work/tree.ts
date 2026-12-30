/**
 * The tree reads of the work store: the outline, the path above an item, what hangs below it, and the counts. An item
 * hangs under its parent (the plan tree) or in a slot of a handoff. Each read is pure.
 */
import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import { type ChecklistCount, checklistCount } from "./checklist";
import type { ItemId, WaitingRow, WorkerStamp } from "./model/item";
import { asItemId, waitingRowOf } from "./model/item";
import type { ItemState, ItemType } from "./model/vocab";
import { isOpenState, OPEN_STATES } from "./model/vocab";
import { type ItemRow, slotOrder, toRow, workerLabel } from "./row";
import { rowToItem, type ItemRow as StoredItemRow } from "./store/rows";
import { COMMENT_CURRENT_SQL, filterClauses, type ListFilter, sqlView } from "./store/view";

export interface Rollup {
    total: number;
    /** The ones in an open state. */
    open: number;
    states: Partial<Record<ItemState, number>>;
}

/** The hours of a node: its own estimate plus the estimates below it; `spent` and `left` only when the log has hours. */
export interface OutlineHours {
    estimate: number;
    spent?: number;
    left?: number;
}

export interface OutlineNode extends Omit<ItemRow, "type"> {
    /** An item's type; "project" for the synthetic top of one project in an outline across projects. */
    type: ItemType | "project";
    /** Unique in one result: the refs from the root down, joined with ">". */
    key: string;
    /** The ref of the node above it in this outline. */
    above: string | null;
    /** How it hangs there: at the top, in the plan tree, or in a slot of a handoff. */
    via: "root" | "parent" | "member";
    /** 0 for a root. */
    depth: number;
    /** Its direct children in the store, also when the result leaves them out. */
    children: number;
    /** Every item below it, on all levels. */
    rollup: Rollup;
    /** False for an item that is there only as the path to a match. */
    match: boolean;
    rank?: string;
    tags: string[];
    for?: string;
    start?: string;
    due?: string;
    estimate?: number;
    updatedTs: string;
    createdTs: string;
    /** When it entered its state: its newest state change, else its creation. */
    stateSinceTs: string;
    /** When it was done or dropped; absent while it is open. */
    closedTs?: string;
    /** Open items that block it (a "blocks" link from them). */
    blockedBy: number;
    /** Open items it blocks. */
    blocks: number;
    /** Open or reopened, waits for nobody, unclaimed, not blocked, and no open item below it. */
    ready: boolean;
    /** Whom it waits for (fields.waitingFor), without the note. */
    waiting?: WaitingRow;
    /** How many triggers it holds. */
    triggers?: number;
    /** How many MRs, PRs or ADO items block it (fields.blockers, w_v164gb6b); ready is false while any does. */
    outsideBlockers?: number;
    hours?: OutlineHours;
    /** The ticked and all task lines of its acceptance text; absent when it has none. */
    checks?: ChecklistCount;
    /** The session or person that made it, named as `worker` is. */
    maker?: string;
    /** Its newest pointer. */
    pointer?: { kind: string; target: string };
}

export type OutlineOrder = "rank" | "created" | "updated" | "due";

export interface OutlineQuery extends Omit<ListFilter, "after" | "order"> {
    /** Every project, each under one synthetic node of type "project"; also when no project is named. */
    all?: boolean;
    /** The order of siblings; the manual order (rank) when absent. A handoff's slots keep their order. */
    order?: OutlineOrder;
    /** Only this item and what is below it. */
    root?: string;
    /** How many levels come back; 8 when absent, 32 at most. */
    depth?: number;
    /** Also the closed items. A `states` filter decides by itself. */
    closed?: boolean;
}

export interface OutlineResult {
    project?: string;
    /** In pre-order: a node, then everything below it. */
    nodes: OutlineNode[];
    /** True when `limit` cut the list. */
    truncated: boolean;
    /** True when items lie below the deepest level that came back: `depth` cut the tree. Absent otherwise. */
    deeper?: boolean;
}

export interface Facets {
    projects: Record<string, number>;
    states: Record<string, number>;
    types: Record<string, number>;
    severities: Record<string, number>;
    tags: { tag: string; count: number }[];
    workers: { worker: string; count: number }[];
    /** Items per whom they wait for, counted without case and spelled as most items spell it. */
    waiting: Record<string, number>;
    /** Items per assignee (w_vzmvwho2), counted and spelled the same way. */
    assignees: Record<string, number>;
    /**
     * Items per name their comments mention now ("@dana" is "dana": lower case, as a mention holds it), so a picker can
     * offer a person who was only ever named (W-10).
     */
    mentioned: Record<string, number>;
}

const DEFAULT_DEPTH = 8;
const MAX_DEPTH = 32;
const DEFAULT_LIMIT = 5000;
const MAX_LIMIT = 20_000;

interface Slim {
    id: string;
    state: ItemState;
    project: string;
    rank: string | null;
    created_ts: string;
    updated_ts: string;
    due: string | null;
    estimate: number | null;
    /** The hours its log lines name, summed; null when none does. */
    spent: number | null;
}

interface Edge {
    above: string;
    below: string;
    via: "parent" | "member";
    slot: string | null;
}

/** Every item with what orders and counts it, and every edge of the tree, in both directions. */
interface Graph {
    items: Map<string, Slim>;
    /** The same items per project, so a read over every project does not scan them all once per project. */
    byProject: Map<string, Slim[]>;
    /** Under an id: the members of a handoff in slot order, then its children in the manual order. */
    below: Map<string, Edge[]>;
    above: Map<string, Edge[]>;
}

function bySibling(a: Slim, b: Slim): number {
    if (a.rank !== b.rank) {
        if (a.rank === null) {
            return 1;
        }

        if (b.rank === null) {
            return -1;
        }

        return a.rank < b.rank ? -1 : 1;
    }

    if (a.created_ts !== b.created_ts) {
        return a.created_ts < b.created_ts ? -1 : 1;
    }

    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const hiddenProjects = new WeakMap<Database, ReadonlySet<string>>();

/**
 * Leaves these projects out of the outline, the facets and the child counts of this connection, as if the store did
 * not hold them: for a store with an old copy of a project that now lives on a server.
 */
export function hideProjects(db: Database, projects: readonly string[]): void {
    hiddenProjects.set(db, new Set(projects));
}

/** The projects `hideProjects` left out of this connection, for a read that filters its own rows. */
export function hiddenOn(db: Database): string[] {
    return [...(hiddenProjects.get(db) ?? [])];
}

function loadGraph(db: Database): Graph {
    const hidden = hiddenProjects.get(db);
    const items = new Map<string, Slim>();

    for (const row of db
        .query<Slim, []>(
            `SELECT i.id, i.state, i.project, i.rank, i.created_ts, i.updated_ts, json_extract(i.fields, '$.due') AS due,
                    json_extract(i.fields, '$.estimate') AS estimate, s.spent AS spent
             FROM items i
             LEFT JOIN (SELECT item, SUM(json_extract(payload, '$.hours')) AS spent FROM changes
                        WHERE kind = 'logged' AND json_extract(payload, '$.hours') IS NOT NULL GROUP BY item) s
               ON s.item = i.id`
        )
        .all()) {
        if (hidden?.has(row.project) !== true) {
            items.set(row.id, row);
        }
    }

    const byProject = new Map<string, Slim[]>();

    for (const item of items.values()) {
        const list = byProject.get(item.project);

        if (list === undefined) {
            byProject.set(item.project, [item]);
        } else {
            list.push(item);
        }
    }

    const edges = db
        .query<Edge, []>(`
        SELECT to_id AS above, from_id AS below, 'parent' AS via, NULL AS slot FROM refs WHERE kind = 'parent'
        UNION ALL
        SELECT r.from_id, r.to_id, 'member', r.slot FROM refs r
        WHERE r.kind = 'member'
          AND r.id = (SELECT MAX(m.id) FROM refs m WHERE m.kind = 'member' AND m.from_id = r.from_id AND m.to_id = r.to_id)
    `)
        .all();
    const below = new Map<string, Edge[]>();
    const above = new Map<string, Edge[]>();

    /** Per parent, where each child sits in its list. */
    const places = new Map<string, Map<string, number>>();

    for (const edge of edges) {
        if (!items.has(edge.above) || !items.has(edge.below) || edge.above === edge.below) {
            continue;
        }

        const siblings = below.get(edge.above) ?? [];
        const place = places.get(edge.above) ?? new Map<string, number>();
        const twin = place.get(edge.below);

        // A member that is also a child of its handoff hangs there once, in its slot. A membership without a slot (an
        // epic's) orders nothing, so the child edge stays and the row keeps its place in the manual order.
        if (twin === undefined) {
            place.set(edge.below, siblings.length);
            places.set(edge.above, place);
            siblings.push(edge);
        } else if (edge.via === "member" && edge.slot !== null) {
            siblings[twin] = edge;
        } else {
            continue;
        }

        below.set(edge.above, siblings);
    }

    for (const siblings of below.values()) {
        siblings.sort((a, b) => {
            if (a.via !== b.via) {
                return a.via === "member" ? -1 : 1;
            }

            const slots = a.via === "member" ? slotOrder(a.slot ?? undefined) - slotOrder(b.slot ?? undefined) : 0;
            return slots !== 0 ? slots : bySibling(items.get(a.below) as Slim, items.get(b.below) as Slim);
        });

        for (const edge of siblings) {
            above.set(edge.below, [...(above.get(edge.below) ?? []), edge]);
        }
    }

    return { items, byProject, below, above };
}

/**
 * The ids below an id on every level, each once, a child before the ids under it. It walks without recursion, so a
 * chain of any depth fits, and a loop of references ends where it closes. Only the asked ids are kept: a set for every
 * link of a long chain would grow with the square of its length.
 */
function descendantsIn(graph: Graph): (id: string) => Set<string> {
    const known = new Map<string, Set<string>>();

    return (id) => {
        const done = known.get(id);

        if (done !== undefined) {
            return done;
        }

        const all = new Set<string>();
        const walked = new Set<string>([id]);
        const stack: string[] = [];
        const push = (above: string) => {
            const edges = graph.below.get(above) ?? [];

            for (let index = edges.length - 1; index >= 0; index--) {
                stack.push(edges[index].below);
            }
        };
        push(id);

        for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
            all.add(next);

            if (walked.has(next)) {
                continue;
            }

            walked.add(next);
            const held = known.get(next);

            if (held === undefined) {
                push(next);
                continue;
            }

            for (const deeper of held) {
                all.add(deeper);
                walked.add(deeper);
            }
        }

        all.delete(id);
        known.set(id, all);
        return all;
    };
}

function rollupIn(graph: Graph, ids: Iterable<string>): Rollup {
    const rollup: Rollup = { total: 0, open: 0, states: {} };

    for (const id of ids) {
        const state = graph.items.get(id)?.state;

        if (state === undefined) {
            continue;
        }

        rollup.total++;
        rollup.states[state] = (rollup.states[state] ?? 0) + 1;

        if (isOpenState(state)) {
            rollup.open++;
        }
    }

    return rollup;
}

/**
 * The tops of an outline. With no project: the items with nothing above them. With one: its items that have nothing
 * of that project above them, except the ones the outline already reaches from another top through a second project.
 */
function rootsIn(graph: Graph, project: string | undefined): string[] {
    const inScope = (id: string) => project === undefined || graph.items.get(id)?.project === project;
    const candidates = project === undefined ? [...graph.items.values()] : (graph.byProject.get(project) ?? []);
    const tops = candidates.filter((item) => !(graph.above.get(item.id) ?? []).some((edge) => inScope(edge.above)));
    const reached = new Set<string>();

    // Every top seeds the walk, also one whose parent is in another project; a loop never hides its own seed.
    for (const top of tops) {
        if (reached.has(top.id)) {
            continue;
        }

        const queue = [top.id];

        for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
            for (const edge of graph.below.get(id) ?? []) {
                if (edge.below !== top.id && !reached.has(edge.below)) {
                    reached.add(edge.below);
                    queue.push(edge.below);
                }
            }
        }
    }

    return tops
        .filter((item) => !reached.has(item.id))
        .sort(bySibling)
        .map((item) => item.id);
}

function clamp(value: number | undefined, fallback: number, range: { min: number; max: number }): number {
    const wanted = value !== undefined && Number.isFinite(value) ? Math.trunc(value) : fallback;
    return Math.max(range.min, Math.min(range.max, wanted));
}

/** The ids that pass the filter of an outline. The project is not part of it: it picks the tops. */
function matchIds(db: Database, query: OutlineQuery): Set<string> {
    const { clauses, params } = filterClauses({ ...query, project: undefined, projects: undefined, order: undefined });

    if (query.states === undefined && query.closed !== true) {
        clauses.push(`state IN (${OPEN_STATES.map(() => "?").join(", ")})`);
        params.push(...OPEN_STATES);
    }

    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.query<{ id: string }, (string | number)[]>(`SELECT id FROM items${where}`).all(...params);
    return new Set(rows.map((row) => row.id));
}

interface Placed {
    id: string;
    key: string;
    above: string | null;
    via: OutlineNode["via"];
    slot: string | null;
    depth: number;
}

function selectStored(db: Database, ids: readonly string[]): Map<string, StoredItemRow> {
    const rows = db
        .query<StoredItemRow, [string]>("SELECT * FROM items WHERE id IN (SELECT value FROM json_each(?))")
        .all(SafeJSON.stringify([...new Set(ids)], { strict: true }));
    return new Map(rows.map((row) => [row.id, row]));
}

/** The sibling order of an outline; `undefined` keeps the manual order the graph was sorted in. */
function siblingOrder(order: OutlineOrder | undefined): ((a: Slim, b: Slim) => number) | undefined {
    switch (order) {
        case "created":
            return (a, b) => (a.created_ts < b.created_ts ? -1 : a.created_ts > b.created_ts ? 1 : bySibling(a, b));
        case "updated":
            return (a, b) => (a.updated_ts > b.updated_ts ? -1 : a.updated_ts < b.updated_ts ? 1 : bySibling(a, b));
        case "due":
            return (a, b) => {
                if (a.due === b.due) {
                    return bySibling(a, b);
                }

                if (a.due === null || b.due === null) {
                    return a.due === null ? 1 : -1;
                }

                return a.due < b.due ? -1 : 1;
            };
        default:
            return undefined;
    }
}

/** The key of the synthetic node of one project in an outline across projects. */
export function projectNodeKey(project: string): string {
    return `project:${project}`;
}

interface NodeFacts {
    stateSince: Map<string, string>;
    blockedBy: Map<string, number>;
    blocks: Map<string, number>;
    claimed: Set<string>;
    newestPointer: Map<string, { kind: string; target: string }>;
}

/** The per-node facts of an outline, read for all placed ids in one pass each. */
function nodeFacts(db: Database, ids: readonly string[]): NodeFacts {
    const list = SafeJSON.stringify([...new Set(ids)], { strict: true });
    const open = OPEN_STATES.map((state) => `'${state}'`).join(", ");
    const stateSince = new Map(
        db
            .query<{ item: string; ts: string }, [string]>(
                `SELECT item, MAX(ts) AS ts FROM changes
                 WHERE kind IN ('moved', 'claimed', 'released') AND item IN (SELECT value FROM json_each(?))
                 GROUP BY item`
            )
            .all(list)
            .map((row) => [row.item, row.ts])
    );
    const blockedBy = new Map<string, number>();
    const blocks = new Map<string, number>();
    const links = db
        .query<{ blocker: string; blocked: string; blockerOpen: number; blockedOpen: number }, [string, string]>(
            `SELECT b.from_id AS blocker, b.to_id AS blocked,
                    s.state IN (${open}) AS blockerOpen, t.state IN (${open}) AS blockedOpen
             FROM refs b JOIN items s ON s.id = b.from_id JOIN items t ON t.id = b.to_id
             WHERE b.kind = 'blocks'
               AND (b.to_id IN (SELECT value FROM json_each(?)) OR b.from_id IN (SELECT value FROM json_each(?)))`
        )
        .all(list, list);

    for (const link of links) {
        if (link.blockerOpen === 1) {
            blockedBy.set(link.blocked, (blockedBy.get(link.blocked) ?? 0) + 1);
        }

        if (link.blockedOpen === 1) {
            blocks.set(link.blocker, (blocks.get(link.blocker) ?? 0) + 1);
        }
    }

    const claimed = new Set(
        db
            .query<{ item: string }, [string]>(
                "SELECT DISTINCT item FROM claims WHERE active = 1 AND item IN (SELECT value FROM json_each(?))"
            )
            .all(list)
            .map((row) => row.item)
    );
    // Two pointers of one time: the row written last wins.
    const newestPointer = new Map(
        db
            .query<{ item: string; kind: string; target: string }, [string]>(
                `SELECT item, kind, target FROM (
                     SELECT item, kind, target,
                            ROW_NUMBER() OVER (PARTITION BY item ORDER BY ts DESC, rowid DESC) AS newest
                     FROM pointers WHERE item IN (SELECT value FROM json_each(?))
                 ) WHERE newest = 1`
            )
            .all(list)
            .map((row) => [row.item, { kind: row.kind, target: row.target }])
    );
    return { stateSince, blockedBy, blocks, claimed, newestPointer };
}

/** The estimates and the logged hours of these items; `left` is the estimate minus the spent hours, never below 0. */
function hoursIn(graph: Graph, ids: Iterable<string>): OutlineHours | undefined {
    let estimate = 0;
    let spent = 0;
    let estimated = false;
    let logged = false;

    for (const id of ids) {
        const item = graph.items.get(id);

        if (typeof item?.estimate === "number") {
            estimate += item.estimate;
            estimated = true;
        }

        if (typeof item?.spent === "number") {
            spent += item.spent;
            logged = true;
        }
    }

    if (!estimated && !logged) {
        return undefined;
    }

    return logged ? { estimate, spent, left: Math.max(estimate - spent, 0) } : { estimate };
}

export function outline(db: Database, query: OutlineQuery): OutlineResult | { missing: string } {
    const graph = loadGraph(db);
    // Every project (or the named ones), each under its own node. The method table asks for it when no project is named.
    const across =
        query.root === undefined &&
        query.project === undefined &&
        (query.all === true || (query.projects !== undefined && query.projects.length > 0));
    let tops: { project: string | null; roots: string[] }[];

    if (query.root !== undefined) {
        const resolved = sqlView(db).resolve(query.root);

        if (resolved === null) {
            return { missing: query.root };
        }

        tops = [{ project: null, roots: [resolved.item.id] }];
    } else if (!across) {
        tops = [{ project: null, roots: rootsIn(graph, query.project) }];
    } else {
        const names =
            query.projects !== undefined && query.projects.length > 0 && query.all !== true
                ? [...new Set(query.projects)]
                : [...new Set([...graph.items.values()].map((item) => item.project))].sort();
        tops = names.map((project) => ({ project, roots: rootsIn(graph, project) }));
    }

    const matched = matchIds(db, query);
    const descendants = descendantsIn(graph);
    const kept = new Map<string, boolean>();
    const keeps = (id: string): boolean => {
        let keep = kept.get(id);

        if (keep === undefined) {
            keep = matched.has(id);

            if (!keep) {
                for (const lower of descendants(id)) {
                    if (matched.has(lower)) {
                        keep = true;
                        break;
                    }
                }
            }

            kept.set(id, keep);
        }

        return keep;
    };
    const order = siblingOrder(query.order);
    const sorted = (edges: readonly Edge[]): readonly Edge[] => {
        if (order === undefined) {
            return edges;
        }

        // The slots of a handoff keep their order; the children under it follow the asked order.
        const members = edges.filter((edge) => edge.via === "member");
        const children = edges
            .filter((edge) => edge.via !== "member")
            .sort((a, b) => order(graph.items.get(a.below) as Slim, graph.items.get(b.below) as Slim));
        return [...members, ...children];
    };
    const levels = clamp(query.depth, DEFAULT_DEPTH, { min: 1, max: MAX_DEPTH }) + (across ? 1 : 0);
    const limit = clamp(query.limit, DEFAULT_LIMIT, { min: 0, max: MAX_LIMIT });
    const placed: Placed[] = [];
    const projectNodes = new Map<number, { project: string; roots: number }>();
    let items = 0;
    let truncated = false;
    let deeper = false;
    const visit = (at: { id: string; via: OutlineNode["via"]; slot: string | null }, trail: string[]): void => {
        if (truncated || !keeps(at.id)) {
            return;
        }

        if (items >= limit) {
            truncated = true;
            return;
        }

        items++;
        const path = [...trail, at.id];
        placed.push({
            id: at.id,
            key: path.join(">"),
            above: trail.at(-1) ?? null,
            via: at.via,
            slot: at.slot,
            depth: trail.length,
        });

        if (path.length >= levels) {
            if (!deeper) {
                deeper = (graph.below.get(at.id) ?? []).some((edge) => !path.includes(edge.below) && keeps(edge.below));
            }

            return;
        }

        for (const edge of sorted(graph.below.get(at.id) ?? [])) {
            // A loop of references ends here: no item is below itself.
            if (!path.includes(edge.below)) {
                visit({ id: edge.below, via: edge.via, slot: edge.slot }, path);
            }
        }
    };

    for (const top of tops) {
        const roots =
            order === undefined
                ? top.roots
                : [...top.roots].sort((a, b) => order(graph.items.get(a) as Slim, graph.items.get(b) as Slim));
        const at = placed.length;
        const trail = top.project === null ? [] : [projectNodeKey(top.project)];

        if (top.project !== null) {
            // A placeholder that keeps the project's place; it is filled below when the project kept a row.
            placed.push({ id: projectNodeKey(top.project), key: "", above: null, via: "root", slot: null, depth: 0 });
        }

        const before = placed.length;

        for (const id of roots) {
            visit({ id, via: "root", slot: null }, trail);
        }

        if (top.project === null) {
            continue;
        }

        if (placed.length === before) {
            placed.splice(at, 1);
            continue;
        }

        projectNodes.set(at, {
            project: top.project,
            roots: placed.slice(before).filter((node) => node.depth === 1).length,
        });
    }

    const itemIds = placed.filter((_, index) => !projectNodes.has(index)).map((node) => node.id);
    const stored = selectStored(db, itemIds);
    const facts = nodeFacts(db, itemIds);
    const nodes: OutlineNode[] = [];

    for (const [index, node] of placed.entries()) {
        const project = projectNodes.get(index);

        if (project !== undefined) {
            nodes.push(projectNode(graph, project));
            continue;
        }

        const row = stored.get(node.id);

        if (row === undefined) {
            continue;
        }

        const item = rowToItem(row);
        const below = descendants(node.id);
        const blockedBy = facts.blockedBy.get(node.id) ?? 0;
        const outside = item.fields.blockers?.length ?? 0;
        const openBelow = [...below].some((id) => {
            const state = graph.items.get(id)?.state;
            return state !== undefined && isOpenState(state);
        });
        const hours = hoursIn(graph, [node.id, ...below]);
        const checks = checklistCount(item.acceptance);
        const pointer = facts.newestPointer.get(node.id);
        nodes.push({
            ...toRow(item, node.slot ?? undefined),
            key: node.key,
            above: node.above,
            via: node.via,
            depth: node.depth,
            children: graph.below.get(node.id)?.length ?? 0,
            rollup: rollupIn(graph, below),
            match: matched.has(node.id),
            ...(item.rank !== undefined ? { rank: item.rank } : {}),
            tags: item.tags,
            ...(item.for !== undefined ? { for: item.for } : {}),
            ...(item.fields.start !== undefined ? { start: item.fields.start } : {}),
            ...(item.fields.due !== undefined ? { due: item.fields.due } : {}),
            ...(item.fields.estimate !== undefined ? { estimate: item.fields.estimate } : {}),
            updatedTs: item.updatedTs,
            createdTs: item.createdTs,
            stateSinceTs: facts.stateSince.get(node.id) ?? item.createdTs,
            ...(item.closedTs !== undefined ? { closedTs: item.closedTs } : {}),
            blockedBy,
            blocks: facts.blocks.get(node.id) ?? 0,
            ready:
                (item.state === "open" || item.state === "reopened") &&
                item.fields.waitingFor === undefined &&
                !facts.claimed.has(node.id) &&
                blockedBy === 0 &&
                outside === 0 &&
                !openBelow,
            ...(hours !== undefined ? { hours } : {}),
            ...(checks !== undefined ? { checks } : {}),
            maker: workerLabel(item.createdBy),
            ...(pointer !== undefined ? { pointer } : {}),
            ...(outside > 0 ? { outsideBlockers: outside } : {}),
            ...(item.fields.waitingFor !== undefined ? { waiting: waitingRowOf(item.fields.waitingFor) } : {}),
            ...(item.fields.triggers !== undefined && item.fields.triggers.length > 0
                ? { triggers: item.fields.triggers.length }
                : {}),
        });
    }

    return {
        ...(query.project !== undefined ? { project: query.project } : {}),
        nodes,
        truncated,
        ...(deeper ? { deeper } : {}),
    };
}

/** The synthetic top of one project: its counts over every item of the project, open and closed. */
function projectNode(graph: Graph, entry: { project: string; roots: number }): OutlineNode {
    const ids = graph.byProject.get(entry.project) ?? [];
    const key = projectNodeKey(entry.project);
    const created = ids.reduce(
        (min, item) => (item.created_ts < min ? item.created_ts : min),
        ids[0]?.created_ts ?? ""
    );
    const updated = ids.reduce((max, item) => (item.updated_ts > max ? item.updated_ts : max), "");
    const hours = hoursIn(
        graph,
        ids.map((item) => item.id)
    );
    return {
        ref: key,
        state: "open",
        type: "project",
        title: entry.project,
        project: entry.project,
        key,
        above: null,
        via: "root",
        depth: 0,
        children: entry.roots,
        rollup: rollupIn(
            graph,
            ids.map((item) => item.id)
        ),
        match: false,
        tags: [],
        updatedTs: updated,
        createdTs: created,
        stateSinceTs: created,
        blockedBy: 0,
        blocks: 0,
        ready: false,
        ...(hours !== undefined ? { hours } : {}),
    };
}

/** The tops of the tree of one project, or of the whole store, in the manual order. */
export function rootIds(db: Database, project?: string): ItemId[] {
    return rootsIn(loadGraph(db), project).map(asItemId);
}

/** The path above an item, the top first: its parent, else the handoff that holds it, and so on up. */
export function ancestorsOf(db: Database, id: ItemId): ItemRow[] {
    const view = sqlView(db);
    const path: ItemRow[] = [];
    const seen = new Set<string>([id]);
    const aboveOf = (below: string) => view.parentOf(below) ?? view.memberships(below)[0]?.handoff ?? null;

    for (let cursor = aboveOf(id); cursor !== null && !seen.has(cursor); cursor = aboveOf(cursor)) {
        const item = view.item(cursor);

        if (item === null) {
            break;
        }

        seen.add(cursor);
        path.unshift(toRow(item));
    }

    return path;
}

/** The ids below an item, nearest level first; `depth` 1 gives only what hangs directly under it. */
export function descendantIds(db: Database, id: ItemId, depth?: number): ItemId[] {
    const graph = loadGraph(db);
    const found = new Set<string>([id]);
    let level: string[] = [id];

    for (let at = 0; level.length > 0 && (depth === undefined || at < depth); at++) {
        const next: string[] = [];

        for (const above of level) {
            for (const edge of graph.below.get(above) ?? []) {
                if (!found.has(edge.below)) {
                    found.add(edge.below);
                    next.push(edge.below);
                }
            }
        }

        level = next;
    }

    found.delete(id);
    return [...found].map(asItemId);
}

/** The counts of everything below each of these items. */
export function rollupOf(db: Database, ids: readonly ItemId[]): Map<string, Rollup> {
    const graph = loadGraph(db);
    const descendants = descendantsIn(graph);
    return new Map(ids.map((id) => [id, rollupIn(graph, descendants(id))]));
}

/** For each of these items: the ref of its parent, and how many items hang directly under it. */
export function familyOf(db: Database, ids: readonly string[]): Map<string, { parent?: string; children: number }> {
    const list = SafeJSON.stringify([...new Set(ids)], { strict: true });
    const family = new Map<string, { parent?: string; children: number }>(ids.map((id) => [id, { children: 0 }]));
    const parents = db
        .query<{ id: string; parent: string }, [string]>(
            "SELECT from_id AS id, to_id AS parent FROM refs WHERE kind = 'parent' AND from_id IN (SELECT value FROM json_each(?))"
        )
        .all(list);

    for (const row of parents) {
        (family.get(row.id) as { parent?: string }).parent = row.parent;
    }

    const counts = db
        .query<{ id: string; n: number }, [string, string, string]>(`
        SELECT above AS id, COUNT(DISTINCT below) AS n FROM (
            SELECT to_id AS above, from_id AS below FROM refs
            WHERE kind = 'parent' AND to_id IN (SELECT value FROM json_each(?))
            UNION ALL
            SELECT from_id, to_id FROM refs WHERE kind = 'member' AND from_id IN (SELECT value FROM json_each(?))
        ) WHERE below NOT IN (SELECT id FROM items WHERE project IN (SELECT value FROM json_each(?)))
        GROUP BY above
    `)
        .all(list, list, SafeJSON.stringify([...(hiddenProjects.get(db) ?? [])], { strict: true }));

    for (const row of counts) {
        (family.get(row.id) as { children: number }).children = row.n;
    }

    return family;
}

/** One more item for a name typed by hand (a wait's who, an assignee): counted without case, per spelling. */
function addSpelling(into: Map<string, Map<string, number>>, value: string | null): void {
    if (typeof value !== "string" || value.trim().length === 0) {
        return;
    }

    const spelled = value.trim();
    const key = spelled.toLowerCase();
    const forms = into.get(key) ?? new Map<string, number>();
    forms.set(spelled, (forms.get(spelled) ?? 0) + 1);
    into.set(key, forms);
}

/** The count of each name under the spelling most items use; a tie takes the first in order. */
function bySpelling(counted: Map<string, Map<string, number>>): Record<string, number> {
    const out: Record<string, number> = {};

    for (const forms of counted.values()) {
        const [name] = [...forms].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
        out[name] = [...forms.values()].reduce((sum, n) => sum + n, 0);
    }

    return out;
}

/** What the items of a project, or the items from one item down, count per state, type, severity, tag and worker. */
export function facets(
    db: Database,
    query: Pick<OutlineQuery, "project" | "projects" | "all" | "root">
): Facets | { missing: string } {
    let where = "";
    const params: string[] = [];

    if (query.root !== undefined) {
        const resolved = sqlView(db).resolve(query.root);

        if (resolved === null) {
            return { missing: query.root };
        }

        where = " WHERE id IN (SELECT value FROM json_each(?))";
        params.push(SafeJSON.stringify([resolved.item.id, ...descendantIds(db, resolved.item.id)], { strict: true }));
    } else if (query.project !== undefined) {
        where = " WHERE project = ?";
        params.push(query.project);
    } else if (query.projects !== undefined && query.projects.length > 0 && query.all !== true) {
        where = " WHERE project IN (SELECT value FROM json_each(?))";
        params.push(SafeJSON.stringify(query.projects, { strict: true }));
    }

    const hidden = hiddenProjects.get(db);

    if (hidden !== undefined && hidden.size > 0) {
        where += `${where === "" ? " WHERE" : " AND"} project NOT IN (SELECT value FROM json_each(?))`;
        params.push(SafeJSON.stringify([...hidden], { strict: true }));
    }

    const rows = db
        .query<
            {
                project: string;
                state: string;
                type: string;
                severity: string | null;
                tags: string;
                worker: string | null;
                who: string | null;
                assignee: string | null;
            },
            string[]
        >(
            `SELECT project, state, type, severity, tags, worker, json_extract(fields, '$.waitingFor.who') AS who, json_extract(fields, '$.assignee') AS assignee FROM items${where}`
        )
        .all(...params);
    const result: Facets = {
        projects: {},
        states: {},
        types: {},
        severities: {},
        tags: [],
        workers: [],
        waiting: {},
        assignees: {},
        mentioned: {},
    };
    const waits = new Map<string, Map<string, number>>();
    const assignees = new Map<string, Map<string, number>>();
    // Tags count without case: one entry per name, spelled as most items spell it.
    const tags = new Map<string, number>();
    const spellings = new Map<string, Map<string, number>>();
    const workers = new Map<string, number>();
    const count = (into: Record<string, number>, key: string) => {
        into[key] = (into[key] ?? 0) + 1;
    };

    for (const row of rows) {
        count(result.projects, row.project);
        count(result.states, row.state);
        count(result.types, row.type);

        if (row.severity !== null) {
            count(result.severities, row.severity);
        }

        const seen = new Set<string>();

        for (const tag of SafeJSON.parse(row.tags, { strict: true }) as string[]) {
            const key = tag.toLowerCase();

            if (seen.has(key)) {
                continue;
            }

            seen.add(key);
            const forms = spellings.get(key) ?? new Map<string, number>();
            forms.set(tag, (forms.get(tag) ?? 0) + 1);
            spellings.set(key, forms);
        }

        const worker =
            row.worker !== null ? workerLabel(SafeJSON.parse(row.worker, { strict: true }) as WorkerStamp) : undefined;

        if (worker !== undefined) {
            workers.set(worker, (workers.get(worker) ?? 0) + 1);
        }

        addSpelling(waits, row.who);
        addSpelling(assignees, row.assignee);
    }

    result.waiting = bySpelling(waits);
    result.assignees = bySpelling(assignees);

    const ranked = (counts: Map<string, number>) =>
        [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name, n]) => ({ name, count: n }));
    const registry = new Map(
        db
            .query<{ name: string }, []>("SELECT name FROM tags WHERE scope = ''")
            .all()
            .map((row) => [row.name.toLowerCase(), row.name])
    );

    for (const [key, forms] of spellings) {
        const name = registry.get(key) ?? [...forms].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
        // Each item added one spelling per name, so the sum counts items.
        tags.set(
            name,
            [...forms.values()].reduce((sum, n) => sum + n, 0)
        );
    }

    result.tags = ranked(tags).map(({ name, count: n }) => ({ tag: name, count: n }));
    result.workers = ranked(workers).map(({ name, count: n }) => ({ worker: name, count: n }));
    // The names the comments of these items mention in their words now: an edit that took a name out takes it away.
    const mentioned = db
        .query<{ name: string; n: number }, string[]>(
            `SELECT m.value AS name, COUNT(DISTINCT c.item) AS n FROM changes c, json_each(c.payload, '$.mentions') m
            WHERE c.kind IN ('commented', 'comment-edited') AND typeof(m.value) = 'text'
            AND c.item IN (SELECT id FROM items${where}) AND ${COMMENT_CURRENT_SQL}
            GROUP BY m.value ORDER BY n DESC, m.value`
        )
        .all(...params);

    for (const row of mentioned) {
        result.mentioned[row.name] = row.n;
    }

    return result;
}
