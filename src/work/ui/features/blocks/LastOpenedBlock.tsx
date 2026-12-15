/**
 * The items and projects opened last (web.recents), the newest first: one opened again moves up (round 4). A place
 * that no longer leads anywhere (an item that does not read, a project that holds nothing) is left out.
 */
import { EventTime } from "@app/work/ui/components/EventTime";
import { LabelChip } from "@app/work/ui/components/LabelChip";
import { useRecents } from "@app/work/ui/features/views/pins";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FolderKanban } from "lucide-react";
import {
    BlockFrame,
    type BlockItem,
    BlockItemRow,
    type BlockProps,
    MORE_CLASS,
    PLACE_LINK_CLASS,
    PlaceRow,
    useBlockRows,
} from "./BlockFrame";

type OpenedEntry = ({ kind: "item" } & BlockItem & { ts: string }) | { kind: "project"; ref: string; ts: string };

/** The recent items the block reads at most; "Show all" never shows more. */
const READ_MAX = 20;

export function LastOpenedBlock({ project, limit, onOpenItem }: BlockProps) {
    const rows = useBlockRows(limit);
    const { recents } = useRecents();
    const projects = useQuery(workQuery("projects", {}));
    const places = recents
        .filter((recent) => recent.kind === "item" || (project === undefined && recent.kind === "project"))
        .slice(0, READ_MAX);
    const items = places.filter((recent) => recent.kind === "item");
    // The sidebar and the command menu read the same items, so most of these come from the cache.
    const reads = useQueries({ queries: items.map((recent) => workQuery("show", { ref: recent.ref })) });
    const reading = (items.length > 0 && reads.every((read) => read.isPending)) || projects.isPending;
    const known = new Map(items.map((recent, at) => [recent.ref, reads[at]?.data?.item]));
    const entries = places.flatMap((recent): OpenedEntry[] => {
        if (recent.kind === "project") {
            return projects.data?.includes(recent.ref) === true
                ? [{ kind: "project", ref: recent.ref, ts: recent.ts }]
                : [];
        }

        const item = known.get(recent.ref);

        if (item === undefined || (project !== undefined && item.project !== project)) {
            return [];
        }

        return [
            { kind: "item", ref: item.id, state: item.state, title: item.title, project: item.project, ts: recent.ts },
        ];
    });

    return (
        <BlockFrame
            id="last-opened"
            entries={reading ? undefined : entries}
            rows={rows}
            entryKey={(entry) => `${entry.kind}:${entry.ref}`}
            renderEntry={(entry) =>
                entry.kind === "item" ? (
                    <BlockItemRow
                        item={entry}
                        onOpenItem={onOpenItem}
                        showProject={project === undefined}
                        when={entry.ts}
                        whenLabel="Opened"
                    />
                ) : (
                    <PlaceRow
                        icon={<FolderKanban className="size-3.5" />}
                        trailing={
                            <EventTime
                                at={entry.ts}
                                label="Opened"
                                className="work-count w-16 flex-none text-end whitespace-nowrap"
                            />
                        }
                    >
                        <Link to="/p/$project" params={{ project: entry.ref }} className={PLACE_LINK_CLASS}>
                            <LabelChip kind="project" value={entry.ref} />
                        </Link>
                    </PlaceRow>
                )
            }
            empty={
                project === undefined
                    ? "Items and projects you open show here."
                    : "Items of this project you open show here."
            }
            emptyAction={
                project === undefined ? (
                    <Link to="/all" className={MORE_CLASS}>
                        Open the list of every project
                    </Link>
                ) : undefined
            }
        />
    );
}
