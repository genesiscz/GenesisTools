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
 * Lays out the members and the edges among and out of them. Edges repeat when both ends were read (out on one, in on
 * the other); they are kept once. A cycle cannot push an item further right than the number of items.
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
    const refs = [...members];

    for (const edge of kept) {
        for (const ref of [edge.from, edge.to]) {
            if (!refs.includes(ref)) {
                refs.push(ref);
            }
        }
    }

    const layer = new Map<string, number>(refs.map((ref) => [ref, 0]));
    const steps = kept.map(ordered).filter((step) => step !== null);

    // Longest path by relaxation; at most one pass per item, so a cycle stops.
    for (let pass = 0; pass < refs.length; pass++) {
        let moved = false;

        for (const { left, right } of steps) {
            const next = (layer.get(left) ?? 0) + 1;

            if (next > (layer.get(right) ?? 0) && next < refs.length) {
                layer.set(right, next);
                moved = true;
            }
        }

        if (!moved) {
            break;
        }
    }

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
