/**
 * The drawn link graph of an epic (M3-34): its items as boxes in columns, what follows up, rechecks, duplicates or
 * blocks what as arrows, "related" as a dotted line. Each box opens its item (and peeks on hover like any ref).
 */

import { workQuery } from "@app/work/ui/lib/hooks";
import { formatCount } from "@genesiscz/utils/format";
import { useQueries } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { type GraphEdge, type GraphNode, layoutLinkGraph } from "./link-graph";
import { linkReadParams, linksOf } from "./link-reads";
import { CHAIN_KINDS, type ChainKind, isChainKind } from "./search-model";

const BOX_W = 168;
const BOX_H = 30;
const GAP_X = 56;
const GAP_Y = 14;
const PAD = 8;
/** An epic with more items than this draws the first ones; the list above names them all. */
const MAX_MEMBERS = 40;

const KIND_FACE: Record<ChainKind, { label: string; dash?: string; tone: string }> = {
    "recheck-of": { label: "recheck of", tone: "var(--chart-3, var(--primary))" },
    "follow-up-of": { label: "follow-up of", tone: "var(--chart-1, var(--primary))" },
    "duplicate-of": { label: "duplicate of", dash: "6 3", tone: "var(--muted-foreground)" },
    blocks: { label: "blocks", tone: "var(--destructive, var(--primary))" },
    related: { label: "related", dash: "2 3", tone: "var(--muted-foreground)" },
};

function xOf(node: GraphNode): number {
    return PAD + node.layer * (BOX_W + GAP_X);
}

function yOf(node: GraphNode): number {
    return PAD + node.row * (BOX_H + GAP_Y);
}

/** An arrow from the right edge of the left box to the left edge of the right one; a "related" line has no head. */
function edgePath(a: GraphNode, b: GraphNode): string {
    const [left, right] = a.layer <= b.layer ? [a, b] : [b, a];
    const x1 = xOf(left) + BOX_W;
    const y1 = yOf(left) + BOX_H / 2;
    const x2 = left.layer === right.layer ? xOf(right) + BOX_W : xOf(right);
    const y2 = yOf(right) + BOX_H / 2;
    const bend = left.layer === right.layer ? 36 : (x2 - x1) / 2;
    return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 + (left.layer === right.layer ? bend : -bend)} ${y2}, ${x2} ${y2}`;
}

export function LinkGraph({ members, titles }: { members: readonly string[]; titles: ReadonlyMap<string, string> }) {
    const shown = members.slice(0, MAX_MEMBERS);
    const read = useQuery({ ...workQuery("batch", linkReadParams(shown)), enabled: shown.length > 0 });

    // The joined refs stand for `shown`, which is a new array on every render.
    const layout = useMemo(() => {
        const edges: GraphEdge[] = [];

        for (const ref of linksOf(read.data ?? [])) {
            if (isChainKind(ref.kind)) {
                edges.push({ from: ref.from, kind: ref.kind, to: ref.to });
            }
        }

        return layoutLinkGraph(shown, edges);
    }, [read.data, shown.join(" ")]);

    if (read.isError) {
        return (
            <p role="alert" className="text-xs work-tone-danger" data-link-graph="failed">
                The links of this epic could not be read: {read.error.message}{" "}
                <button type="button" className="work-link" onClick={() => void read.refetch()}>
                    Retry
                </button>
            </p>
        );
    }

    if (read.isPending && shown.length > 0) {
        return <p className="text-xs text-muted-foreground">Reading the links</p>;
    }

    if (layout.edges.length === 0) {
        return (
            <p className="text-xs text-muted-foreground" data-link-graph="empty">
                No item of this epic follows up, rechecks, duplicates, blocks or relates to another one.
            </p>
        );
    }

    const width = PAD * 2 + layout.layers * BOX_W + (layout.layers - 1) * GAP_X;
    const height = PAD * 2 + layout.rows * BOX_H + (layout.rows - 1) * GAP_Y;
    const byRef = new Map(layout.nodes.map((node) => [node.ref, node]));
    const kinds = CHAIN_KINDS.filter((kind) => layout.edges.some((edge) => edge.kind === kind));

    return (
        <figure className="m-0 flex flex-col gap-2" data-link-graph="">
            <div className="overflow-x-auto">
                <svg
                    width={width}
                    height={height}
                    viewBox={`0 0 ${width} ${height}`}
                    role="img"
                    aria-label={`Link graph: ${formatCount(layout.nodes.length, "item")}, ${formatCount(layout.edges.length, "link")}`}
                >
                    <defs>
                        {kinds.map((kind) => (
                            <marker
                                key={kind}
                                id={`work-graph-head-${kind}`}
                                viewBox="0 0 8 8"
                                refX="7"
                                refY="4"
                                markerWidth="7"
                                markerHeight="7"
                                orient="auto-start-reverse"
                            >
                                <path d="M 0 0 L 8 4 L 0 8 z" fill={KIND_FACE[kind].tone} />
                            </marker>
                        ))}
                    </defs>
                    {layout.edges.map((edge) => {
                        const from = byRef.get(edge.from);
                        const to = byRef.get(edge.to);

                        if (from === undefined || to === undefined) {
                            return null;
                        }

                        const face = KIND_FACE[edge.kind];
                        // The arrow points at the item the link names: "A follow-up of B" points at B.
                        const head = edge.kind === "related" ? undefined : `url(#work-graph-head-${edge.kind})`;
                        const forward = from.layer <= to.layer;
                        return (
                            <path
                                key={`${edge.from}-${edge.kind}-${edge.to}`}
                                d={edgePath(from, to)}
                                fill="none"
                                stroke={face.tone}
                                strokeWidth={1.5}
                                strokeDasharray={face.dash}
                                markerEnd={forward ? head : undefined}
                                markerStart={forward ? undefined : head}
                                data-graph-edge={edge.kind}
                            >
                                <title>{`${edge.from} ${face.label} ${edge.to}`}</title>
                            </path>
                        );
                    })}
                    {layout.nodes.map((node) => {
                        const title = titles.get(node.ref) ?? node.ref;
                        return (
                            <Link key={node.ref} to="/item/$ref" params={{ ref: node.ref }} data-peek-ref={node.ref}>
                                <g data-graph-node={node.ref}>
                                    <rect
                                        x={xOf(node)}
                                        y={yOf(node)}
                                        width={BOX_W}
                                        height={BOX_H}
                                        rx={6}
                                        fill="var(--card)"
                                        stroke={node.outside ? "var(--muted-foreground)" : "var(--border)"}
                                        strokeDasharray={node.outside ? "3 3" : undefined}
                                    />
                                    <foreignObject x={xOf(node) + 6} y={yOf(node)} width={BOX_W - 12} height={BOX_H}>
                                        <div
                                            className="flex h-full items-center truncate text-[0.75rem] text-foreground"
                                            title={`${node.ref} ${title}${node.outside ? " (outside this epic)" : ""}`}
                                        >
                                            <span className="truncate">{title}</span>
                                        </div>
                                    </foreignObject>
                                </g>
                            </Link>
                        );
                    })}
                </svg>
            </div>
            <figcaption className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {kinds.map((kind) => (
                    <span key={kind} className="flex items-center gap-1">
                        <svg width="22" height="6" aria-hidden="true">
                            <line
                                x1="0"
                                y1="3"
                                x2="22"
                                y2="3"
                                stroke={KIND_FACE[kind].tone}
                                strokeWidth="1.5"
                                strokeDasharray={KIND_FACE[kind].dash}
                            />
                        </svg>
                        {KIND_FACE[kind].label}
                    </span>
                ))}
                <span>Arrows point at the item a link names. A dashed box is outside this epic.</span>
                {members.length > MAX_MEMBERS && (
                    <span data-link-graph-cut="">
                        The graph reads the links of the first {MAX_MEMBERS} of {members.length} items; the list of
                        children has all of them.
                    </span>
                )}
            </figcaption>
        </figure>
    );
}
