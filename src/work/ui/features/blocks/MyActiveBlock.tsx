/** The open items the owner holds active, the last changed first (round 4). */
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { BlockFrame, BlockItemRow, type BlockProps, MORE_CLASS, useBlockRows } from "./BlockFrame";
import { myActiveItems, openOutlineParams } from "./blocks-model";

export function MyActiveBlock({ project, limit, onOpenItem }: BlockProps) {
    const rows = useBlockRows(limit);
    const outline = useQuery(workQuery("outline", openOutlineParams(project)));
    const entries = useMemo(
        () => (outline.data === undefined ? undefined : myActiveItems(outline.data.nodes, project)),
        [outline.data, project]
    );

    return (
        <BlockFrame
            id="my-active"
            entries={entries}
            rows={rows}
            error={outline.error}
            onRetry={() => void outline.refetch()}
            entryKey={(node) => node.ref}
            renderEntry={(node) => (
                <BlockItemRow
                    item={node}
                    onOpenItem={onOpenItem}
                    showProject={project === undefined}
                    when={node.updatedTs}
                    whenLabel="Changed"
                />
            )}
            more={
                <Link to="/me" className={MORE_CLASS}>
                    Show all
                </Link>
            }
            empty="You hold no active item."
            emptyAction={
                project === undefined ? (
                    <Link to="/all" search={{ ready: true }} className={MORE_CLASS}>
                        Pick one that is ready to start
                    </Link>
                ) : (
                    <Link to="/p/$project" params={{ project }} search={{ ready: true }} className={MORE_CLASS}>
                        Pick one that is ready to start
                    </Link>
                )
            }
        />
    );
}
