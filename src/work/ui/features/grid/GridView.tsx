import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQuery } from "@tanstack/react-query";

export interface GridViewProps extends WorkViewProps {
    mode: "tree" | "list";
}

/** The shell's read-only outline. Package P10 replaces it with the table (work item w_kg1bfmin). */
export function GridView({ project, search, mode, onOpenItem }: GridViewProps) {
    const outline = useQuery(workQuery("outline", { project, depth: 3 }, { project }));

    if (outline.isPending) {
        return <LoadingRows />;
    }

    if (outline.isError) {
        return <ErrorNote error={outline.error} />;
    }

    if (outline.data.nodes.length === 0) {
        return <p className="work-note">No open items in {project}.</p>;
    }

    return (
        <div className="work-rows">
            {outline.data.nodes.map((node) => (
                <button
                    type="button"
                    key={node.key}
                    className="work-row"
                    aria-current={search.item === node.ref ? "true" : undefined}
                    style={
                        mode === "tree"
                            ? { paddingInlineStart: `calc(var(--work-pad-x) + ${node.depth * 1.25}rem)` }
                            : undefined
                    }
                    onClick={() => onOpenItem(node.ref)}
                >
                    <StateGlyph state={node.state} />
                    <span className="work-ref">{node.ref}</span>
                    <span className="work-row-title">{node.title}</span>
                    {node.rollup.total > 0 && (
                        <span className="work-count">
                            {node.rollup.open}/{node.rollup.total}
                        </span>
                    )}
                </button>
            ))}
        </div>
    );
}
