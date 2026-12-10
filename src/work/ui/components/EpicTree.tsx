import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { workQuery } from "@app/work/ui/lib/hooks";
import { Tree, type TreeNode } from "@genesiscz/utils/ui/vitrinka/collection/tree";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

interface Branch extends TreeNode {
    children: Branch[];
}

/** The type shows by the row's place under "Epics", so a title's "Epic:" prefix only cuts the name (W1-9). */
function shortTitle(title: string): string {
    return title.replace(/^epic:\s*/i, "") || title;
}

/** The pre-order epic outline as nested tree nodes. A node's id is its outline key, which is unique in one result. */
function nest(nodes: readonly OutlineNode[]): Branch[] {
    const roots: Branch[] = [];
    const path: Branch[] = [];

    for (const node of nodes) {
        const branch: Branch = {
            id: node.key,
            label: shortTitle(node.title),
            lead: <StateGlyph state={node.state} />,
            end:
                node.rollup.total > 0 ? (
                    <span aria-hidden="true" className="work-count">
                        {node.rollup.open} open
                    </span>
                ) : undefined,
            said: node.rollup.total > 0 ? `${node.rollup.open} of ${node.rollup.total} open` : undefined,
            children: [],
        };
        path.length = node.depth;
        (node.depth === 0 ? roots : path[node.depth - 1].children).push(branch);
        path.push(branch);
    }

    return roots;
}

export interface EpicTreeProps {
    project: string;
    /** The ref of the epic that the workspace shows (`under` in the URL). */
    current?: string;
    /** Called with the picked epic's ref; with undefined when the current one is picked again. */
    onPick: (ref: string | undefined) => void;
}

/** The epics of the open project as a tree in the sidebar. A pick scopes the workspace to that epic. */
export function EpicTree({ project, current, onPick }: EpicTreeProps) {
    const outline = useQuery(workQuery("outline", { project, type: ["epic"] }, { project }));
    const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
    const nodes = outline.data?.nodes;
    const tree = useMemo(() => nest(nodes ?? []), [nodes]);
    const refOf = useMemo(() => new Map((nodes ?? []).map((node) => [node.key, node.ref])), [nodes]);
    const currentKey = current === undefined ? undefined : nodes?.find((node) => node.ref === current)?.key;

    if (tree.length === 0) {
        return null;
    }

    return (
        <section className="work-side-tree" aria-label="Epics">
            <h2 className="work-side-label">Epics</h2>
            <Tree
                aria-label={`Epics of ${project}`}
                nodes={tree}
                open={open}
                onOpen={(id, isOpen) =>
                    setOpen((before) => {
                        const next = new Set(before);

                        if (isOpen) {
                            next.add(id);
                        } else {
                            next.delete(id);
                        }

                        return next;
                    })
                }
                current={currentKey}
                onSelect={(id) => {
                    const ref = refOf.get(id);
                    onPick(ref === current ? undefined : ref);
                }}
            />
        </section>
    );
}
