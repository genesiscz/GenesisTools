/** The open items whose wait names the owner, the longest waiting first (round 4). */
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { BlockFrame, BlockItemRow, type BlockProps, MORE_CLASS, useBlockRows } from "./BlockFrame";
import { openOutlineParams, waitingForMe } from "./blocks-model";

export function WaitsForMeBlock({ project, limit, onOpenItem }: BlockProps) {
    const rows = useBlockRows(limit);
    const outline = useQuery(workQuery("outline", openOutlineParams(project)));
    const entries = useMemo(
        () => (outline.data === undefined ? undefined : waitingForMe(outline.data.nodes, project)),
        [outline.data, project]
    );

    return (
        <BlockFrame
            id="waits-for-me"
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
                    when={node.waiting?.since}
                    whenLabel="Waiting since"
                />
            )}
            more={
                <Link to="/me" search={{ tab: "asked" }} className={MORE_CLASS}>
                    Show all
                </Link>
            }
            empty="Nothing waits for you. An item shows here when its Waiting for names you."
        />
    );
}
