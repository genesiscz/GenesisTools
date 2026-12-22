/**
 * The link graph of an epic as a picture (M3-34): its items and what they link to, in columns by order. An item that
 * another one follows up, rechecks, duplicates or blocks stands left of it; "related" ties two items without an order.
 * A hand layout: columns by the longest chain to the item, rows in the epic's order.
 */
import type { ChainKind } from "./search-model";

export interface GraphEdge {
    from: string;
    kind: ChainKind;
    to: string;
}

export interface GraphNode {
    ref: string;
    /** The column, 0 at the left. */
    layer: number;
    /** The row within the column. */
    row: number;
    /** Outside the epic: linked from one of its items. */
    outside: boolean;
}

export interface GraphLayout {
    nodes: GraphNode[];
    edges: GraphEdge[];
    layers: number;
    rows: number;
}

/** The edge as it reads left to right: the earlier item first. "blocks" already reads that way, the others are reversed. */
function ordered(edge: GraphEdge): { left: string; right: string } | null {
    if (edge.kind === "related") {
        return null;
    }

    return edge.kind === "blocks" ? { left: edge.from, right: edge.to } : { left: edge.to, right: edge.from };
}

/**
 * The column of each item: the longest chain of arrows that ends at it. A cycle is one step of that chain, so its
 * items stand together and an item outside the cycle cannot move them. Tarjan's walk emits the cycles (strongly
 * connected groups) from the last column to the first; it keeps its own stack, so a long chain cannot overflow.
 */
function layersOf(refs: readonly string[], steps: readonly { left: string; right: string }[]): Map<string, number> {
    const next = new Map<string, string[]>(refs.map((ref) => [ref, []]));

    for (const { left, right } of steps) {
        next.get(left)?.push(right);
    }

    const index = new Map<string, number>();
    const low = new Map<string, number>();
    const open: string[] = [];
    const isOpen = new Set<string>();
    const groups: string[][] = [];
    const groupOf = new Map<string, number>();
    const walk: { ref: string; at: number }[] = [];
    const enter = (ref: string) => {
        index.set(ref, index.size);
        low.set(ref, index.size - 1);
        open.push(ref);
        isOpen.add(ref);
        walk.push({ ref, at: 0 });
    };
    const lower = (ref: string, value: number) => low.set(ref, Math.min(low.get(ref) ?? value, value));

    for (const start of refs) {
        if (index.has(start)) {
            continue;
        }

        enter(start);

        while (walk.length > 0) {
            const frame = walk[walk.length - 1];
            const to = next.get(frame.ref)?.[frame.at];

            if (to !== undefined) {
                frame.at += 1;

                if (!index.has(to)) {
                    enter(to);
                } else if (isOpen.has(to)) {
                    lower(frame.ref, index.get(to) ?? 0);
                }

                continue;
            }

            walk.pop();
            const parent = walk[walk.length - 1];

            if (parent !== undefined) {
                lower(parent.ref, low.get(frame.ref) ?? 0);
            }

            if (low.get(frame.ref) !== index.get(frame.ref)) {
                continue;
            }

            const group = open.splice(open.lastIndexOf(frame.ref));

            for (const ref of group) {
                isOpen.delete(ref);
                groupOf.set(ref, groups.length);
            }

            groups.push(group);
        }
    }

    const column = new Array<number>(groups.length).fill(0);

    for (let at = groups.length - 1; at >= 0; at--) {
        for (const ref of groups[at]) {
            for (const to of next.get(ref) ?? []) {
                const target = groupOf.get(to) ?? at;

                if (target !== at) {
                    column[target] = Math.max(column[target], column[at] + 1);
                }
            }
        }
    }

    return new Map(refs.map((ref) => [ref, column[groupOf.get(ref) ?? 0] ?? 0]));
}

/**
 * Lays out the members and the edges among and out of them. Edges repeat when both ends were read (out on one, in on
 * the other); they are kept once. The items of a cycle share one column.
 */
export function layoutLinkGraph(members: readonly string[], edges: readonly GraphEdge[]): GraphLayout {
    const unique = new Map<string, GraphEdge>();

    for (const edge of edges) {
        if (edge.from !== edge.to) {
            unique.set(`${edge.from} ${edge.kind} ${edge.to}`, edge);
        }
    }

    const kept = [...unique.values()];
    const inside = new Set(members);
    const known = new Set(members);
    const refs = [...members];

    for (const edge of kept) {
        for (const ref of [edge.from, edge.to]) {
            if (!known.has(ref)) {
                known.add(ref);
                refs.push(ref);
            }
        }
    }

    const layer = layersOf(
        refs,
        kept.map(ordered).filter((step) => step !== null)
    );

    const rowsByLayer = new Map<number, number>();
    const nodes = refs.map((ref): GraphNode => {
        const at = layer.get(ref) ?? 0;
        const row = rowsByLayer.get(at) ?? 0;
        rowsByLayer.set(at, row + 1);
        return { ref, layer: at, row, outside: !inside.has(ref) };
    });

    return {
        nodes,
        edges: kept,
        layers: Math.max(0, ...nodes.map((node) => node.layer)) + 1,
        rows: Math.max(0, ...rowsByLayer.values()),
    };
}
