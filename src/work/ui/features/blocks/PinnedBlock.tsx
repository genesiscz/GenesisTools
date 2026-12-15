/** What the owner pinned (web.favorites): items, projects and saved views, in the order they were pinned (round 4). */
import { LabelChip } from "@app/work/ui/components/LabelChip";
import type { WebView } from "@app/work/ui/features/filters/filters";
import { useWebViews } from "@app/work/ui/features/filters/views-store";
import { useFavorites } from "@app/work/ui/features/views/pins";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQueries } from "@tanstack/react-query";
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
import { SavedViewRow } from "./SavedViewsBlock";

type PinEntry =
    | ({ kind: "item" } & BlockItem)
    | { kind: "project"; ref: string }
    | { kind: "view"; ref: string; view: WebView };

export function PinnedBlock({ project, limit, onOpenItem }: BlockProps) {
    const rows = useBlockRows(limit);
    const { pins } = useFavorites();
    const { views } = useWebViews();
    const itemPins = pins.filter((pin) => pin.kind === "item");
    const reads = useQueries({ queries: itemPins.map((pin) => workQuery("show", { ref: pin.ref })) });
    const reading = itemPins.length > 0 && reads.every((read) => read.isPending);
    const items = new Map(itemPins.map((pin, at) => [pin.ref, reads[at]?.data?.item]));
    const entries = pins.flatMap((pin): PinEntry[] => {
        if (pin.kind === "item") {
            const item = items.get(pin.ref);

            if (item === undefined || (project !== undefined && item.project !== project)) {
                return [];
            }

            return [{ kind: "item", ref: item.id, state: item.state, title: item.title, project: item.project }];
        }

        if (pin.kind === "project") {
            return project === undefined || pin.ref === project ? [{ kind: "project", ref: pin.ref }] : [];
        }

        const view = views.find((entry) => entry.id === pin.ref);
        return view === undefined || (project !== undefined && view.scope !== project)
            ? []
            : [{ kind: "view", ref: view.id, view }];
    });

    return (
        <BlockFrame
            id="pinned"
            entries={reading ? undefined : entries}
            rows={rows}
            entryKey={(entry) => `${entry.kind}:${entry.ref}`}
            renderEntry={(entry) =>
                entry.kind === "item" ? (
                    <BlockItemRow item={entry} onOpenItem={onOpenItem} showProject={project === undefined} />
                ) : entry.kind === "project" ? (
                    <PlaceRow icon={<FolderKanban className="size-3.5" />}>
                        <Link to="/p/$project" params={{ project: entry.ref }} className={PLACE_LINK_CLASS}>
                            <LabelChip kind="project" value={entry.ref} />
                        </Link>
                    </PlaceRow>
                ) : (
                    <SavedViewRow view={entry.view} showScope={project === undefined} />
                )
            }
            empty="Pin an item from its peek (Space on a row) or the command menu."
            emptyAction={
                project === undefined ? (
                    <Link to="/all" className={MORE_CLASS}>
                        Open the list to pin from
                    </Link>
                ) : undefined
            }
        />
    );
}
