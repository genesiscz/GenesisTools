/** Items changed in the last week, closed ones too, the last change first (round 4). */
import { ITEM_LINE_FIELDS, itemLines } from "@app/work/ui/features/overview/overview-model";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";
import { BlockFrame, BlockItemRow, type BlockProps, MORE_CLASS, useBlockRows } from "./BlockFrame";
import { CHANGED_DAYS, changedLately } from "./blocks-model";

/** The last changed items the block reads; it counts those of the last week among them. */
const READ_MAX = 100;

export function ChangedLatelyBlock({ project, limit, onOpenItem }: BlockProps) {
    const rows = useBlockRows(limit);
    const read = useQuery(
        workQuery(
            "list",
            {
                ...(project === undefined ? {} : { project }),
                order: "updated",
                limit: READ_MAX,
                fields: ITEM_LINE_FIELDS,
            },
            project === undefined ? undefined : { project }
        )
    );
    const lines = useMemo(() => (read.data === undefined ? undefined : itemLines(read.data)), [read.data]);
    const entries = useMemo(
        () => (lines === undefined ? undefined : changedLately(lines, { project })),
        [lines, project]
    );
    // Every line the read brought changed this week, and the read was full: there are more than it shows.
    const cut =
        lines !== undefined && entries !== undefined && lines.length >= READ_MAX && entries.length === lines.length;

    return (
        <BlockFrame
            id="changed-lately"
            entries={entries}
            rows={rows}
            error={read.error}
            onRetry={() => void read.refetch()}
            entryKey={(line) => line.ref}
            renderEntry={(line) => (
                <BlockItemRow
                    item={line}
                    onOpenItem={onOpenItem}
                    showProject={project === undefined}
                    when={line.updated}
                />
            )}
            more={
                <Link to="/activity" search={project === undefined ? {} : { project }} className={MORE_CLASS}>
                    Show all
                </Link>
            }
            empty={`Nothing changed in the last ${CHANGED_DAYS} days.`}
            countText={cut ? `${READ_MAX}+` : undefined}
        />
    );
}
