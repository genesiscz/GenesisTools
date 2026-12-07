/**
 * The tree reads of the work store: the outline, the path above an item, what hangs below it, and the counts. An item
 * hangs under its parent (the plan tree) or in a slot of a handoff. Each read is pure.
 */
import type { Database } from "bun:sqlite";
import { SafeJSON } from "@genesiscz/utils/json";
import type { ItemId, WorkerStamp } from "./model/item";
import { asItemId } from "./model/item";
import type { ItemState } from "./model/vocab";
import { isOpenState, OPEN_STATES } from "./model/vocab";
import { type ItemRow, slotOrder, toRow, workerLabel } from "./row";
import { rowToItem, type ItemRow as StoredItemRow } from "./store/rows";
import { filterClauses, type ListFilter, sqlView } from "./store/view";

export interface Rollup {
    total: number;
    /** The ones in an open state. */
    open: number;
    states: Partial<Record<ItemState, number>>;
}

export interface OutlineNode extends ItemRow {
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
}

export interface OutlineQuery extends Omit<ListFilter, "after" | "order"> {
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
}

export interface Facets {
    states: Record<string, number>;
    types: Record<string, number>;
    severities: Record<string, number>;
    tags: { tag: string; count: number }[];
    workers: { worker: string; count: number }[];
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

function loadGraph(db: Database): Graph {
    const items = new Map<string, Slim>();

    for (const row of db.query<Slim, []>("SELECT id, state, project, rank, created_ts FROM items").all()) {
        items.set(row.id, row);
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

    for (const edge of edges) {
        if (!items.has(edge.above) || !items.has(edge.below) || edge.above === edge.below) {
            continue;
        }

        const siblings = below.get(edge.above) ?? [];
        const twin = siblings.findIndex((other) => other.below === edge.below);

        // A member that is also a child of its handoff hangs there once, in its slot.
        if (twin === -1) {
            siblings.push(edge);
        } else if (edge.via === "member") {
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

    return { items, below, above };
}

/** The ids below an id on every level, each once. A loop of references ends where it closes. */
function descendantsIn(graph: Graph): (id: string) => Set<string> {
    const known = new Map<string, Set<string>>();
    const open = new Set<string>();
    const of = (id: string): Set<string> => {
        const done = known.get(id);

        if (done !== undefined) {
            return done;
        }

        const all = new Set<string>();

        if (open.has(id)) {
            return all;
        }

        open.add(id);

        for (const edge of graph.below.get(id) ?? []) {
            all.add(edge.below);

            for (const deeper of of(edge.below)) {
                all.add(deeper);
            }
        }

        open.delete(id);
        all.delete(id);
        known.set(id, all);
        return all;
    };

    return of;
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
    const tops = [...graph.items.values()].filter(
        (item) => inScope(item.id) && !(graph.above.get(item.id) ?? []).some((edge) => inScope(edge.above))
    );
    const reached = new Set<string>();
    const queue = tops.filter((item) => !graph.above.has(item.id)).map((item) => item.id);

    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        for (const edge of graph.below.get(id) ?? []) {
            if (!reached.has(edge.below)) {
                reached.add(edge.below);
                queue.push(edge.below);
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
    const { clauses, params } = filterClauses({ ...query, project: undefined });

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

export function outline(db: Database, query: OutlineQuery): OutlineResult | { missing: string } {
    const graph = loadGraph(db);
    let roots: string[];

    if (query.root !== undefined) {
        const resolved = sqlView(db).resolve(query.root);

        if (resolved === null) {
            return { missing: query.root };
        }

        roots = [resolved.item.id];
    } else {
        roots = rootsIn(graph, query.project);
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
    const levels = clamp(query.depth, DEFAULT_DEPTH, { min: 1, max: MAX_DEPTH });
    const limit = clamp(query.limit, DEFAULT_LIMIT, { min: 0, max: MAX_LIMIT });
    const placed: Placed[] = [];
    let truncated = false;
    const visit = (at: { id: string; via: OutlineNode["via"]; slot: string | null }, trail: string[]): void => {
        if (truncated || !keeps(at.id)) {
            return;
        }

        if (placed.length >= limit) {
            truncated = true;
            return;
        }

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
            return;
        }

        for (const edge of graph.below.get(at.id) ?? []) {
            // A loop of references ends here: no item is below itself.
            if (!path.includes(edge.below)) {
                visit({ id: edge.below, via: edge.via, slot: edge.slot }, path);
            }
        }
    };

    for (const id of roots) {
        visit({ id, via: "root", slot: null }, []);
    }

    const stored = selectStored(
        db,
        placed.map((node) => node.id)
    );
    const nodes: OutlineNode[] = [];

    for (const node of placed) {
        const row = stored.get(node.id);

        if (row === undefined) {
            continue;
        }

        const item = rowToItem(row);
        nodes.push({
            ...toRow(item, node.slot ?? undefined),
            key: node.key,
            above: node.above,
            via: node.via,
            depth: node.depth,
            children: graph.below.get(node.id)?.length ?? 0,
            rollup: rollupIn(graph, descendants(node.id)),
            match: matched.has(node.id),
            ...(item.rank !== undefined ? { rank: item.rank } : {}),
            tags: item.tags,
            ...(item.for !== undefined ? { for: item.for } : {}),
            ...(item.fields.start !== undefined ? { start: item.fields.start } : {}),
            ...(item.fields.due !== undefined ? { due: item.fields.due } : {}),
            ...(item.fields.estimate !== undefined ? { estimate: item.fields.estimate } : {}),
            updatedTs: item.updatedTs,
        });
    }

    return { ...(query.project !== undefined ? { project: query.project } : {}), nodes, truncated };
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
        .query<{ id: string; n: number }, [string, string]>(`
        SELECT above AS id, COUNT(DISTINCT below) AS n FROM (
            SELECT to_id AS above, from_id AS below FROM refs
            WHERE kind = 'parent' AND to_id IN (SELECT value FROM json_each(?))
            UNION ALL
            SELECT from_id, to_id FROM refs WHERE kind = 'member' AND from_id IN (SELECT value FROM json_each(?))
        ) GROUP BY above
    `)
        .all(list, list);

    for (const row of counts) {
        (family.get(row.id) as { children: number }).children = row.n;
    }

    return family;
}

/** What the items of a project, or the items from one item down, count per state, type, severity, tag and worker. */
export function facets(db: Database, query: Pick<OutlineQuery, "project" | "root">): Facets | { missing: string } {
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
    }

    const rows = db
        .query<{ state: string; type: string; severity: string | null; tags: string; worker: string | null }, string[]>(
            `SELECT state, type, severity, tags, worker FROM items${where}`
        )
        .all(...params);
    const result: Facets = { states: {}, types: {}, severities: {}, tags: [], workers: [] };
    const tags = new Map<string, number>();
    const workers = new Map<string, number>();
    const count = (into: Record<string, number>, key: string) => {
        into[key] = (into[key] ?? 0) + 1;
    };

    for (const row of rows) {
        count(result.states, row.state);
        count(result.types, row.type);

        if (row.severity !== null) {
            count(result.severities, row.severity);
        }

        for (const tag of SafeJSON.parse(row.tags, { strict: true }) as string[]) {
            tags.set(tag, (tags.get(tag) ?? 0) + 1);
        }

        const worker =
            row.worker !== null ? workerLabel(SafeJSON.parse(row.worker, { strict: true }) as WorkerStamp) : undefined;

        if (worker !== undefined) {
            workers.set(worker, (workers.get(worker) ?? 0) + 1);
        }
    }

    const ranked = (counts: Map<string, number>) =>
        [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name, n]) => ({ name, count: n }));
    result.tags = ranked(tags).map(({ name, count: n }) => ({ tag: name, count: n }));
    result.workers = ranked(workers).map(({ name, count: n }) => ({ worker: name, count: n }));
    return result;
}
