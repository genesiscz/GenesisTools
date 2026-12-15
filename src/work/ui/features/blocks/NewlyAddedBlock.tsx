/** Open items added in the last two weeks, the newest first (round 4). */
import { CreateAction } from "@app/work/ui/features/create";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { BlockFrame, BlockItemRow, type BlockProps, MORE_CLASS, useBlockRows } from "./BlockFrame";
import { NEW_DAYS, newlyAdded, openOutlineParams } from "./blocks-model";

export function NewlyAddedBlock({ project, limit, onOpenItem }: BlockProps) {
    const rows = useBlockRows(limit);
    const outline = useQuery(workQuery("outline", openOutlineParams(project)));
    const entries = useMemo(
        () => (outline.data === undefined ? undefined : newlyAdded(outline.data.nodes, { project })),
        [outline.data, project]
    );

    return (
        <BlockFrame
            id="newly-added"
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
                    when={node.createdTs}
                    whenLabel="Added"
                />
            )}
            more={
                project === undefined ? (
                    <Link to="/all" search={{ view: "list", sort: "-created" }} className={MORE_CLASS}>
                        Show all
                    </Link>
                ) : (
                    <Link
                        to="/p/$project"
                        params={{ project }}
                        search={{ view: "list", sort: "-created" }}
                        className={MORE_CLASS}
                    >
                        Show all
                    </Link>
                )
            }
            empty={`No open item was added in the last ${NEW_DAYS} days.`}
            emptyAction={<CreateAction label="New item" prefill={project === undefined ? {} : { project }} />}
        />
    );
}
