/** The saved views (web.views): a filter of a list kept under a name, in the order they were saved (round 4). */

import { LabelChip } from "@app/work/ui/components/LabelChip";
import type { WebView } from "@app/work/ui/features/filters/filters";
import { useWebViews } from "@app/work/ui/features/filters/views-store";
import { Link } from "@tanstack/react-router";
import { ListFilter } from "lucide-react";
import { BlockFrame, type BlockProps, MORE_CLASS, PLACE_LINK_CLASS, PlaceRow, useBlockRows } from "./BlockFrame";
import { viewsFor } from "./blocks-model";

/** One saved view: its name opens the list it filters. */
export function SavedViewRow({ view, showScope }: { view: WebView; showScope: boolean }) {
    const search = Object.fromEntries(new URLSearchParams(view.search));

    return (
        <PlaceRow
            icon={<ListFilter className="size-3.5" />}
            trailing={
                showScope &&
                (view.scope === "all" ? (
                    <span className="work-count flex-none">every project</span>
                ) : (
                    <span className="flex max-w-[8rem] min-w-0 flex-none">
                        <LabelChip kind="project" value={view.scope} />
                    </span>
                ))
            }
        >
            {view.scope === "all" ? (
                <Link to="/all" search={search} className={PLACE_LINK_CLASS}>
                    {view.name}
                </Link>
            ) : (
                <Link to="/p/$project" params={{ project: view.scope }} search={search} className={PLACE_LINK_CLASS}>
                    {view.name}
                </Link>
            )}
        </PlaceRow>
    );
}

export function SavedViewsBlock({ project, limit }: BlockProps) {
    const rows = useBlockRows(limit);
    const { views } = useWebViews();

    return (
        <BlockFrame
            id="saved-views"
            entries={viewsFor(views, project)}
            rows={rows}
            entryKey={(view) => view.id}
            renderEntry={(view) => <SavedViewRow view={view} showScope={project === undefined} />}
            empty="Save the filters of a list as a view from its Views menu, and it shows here."
            emptyAction={
                project === undefined ? (
                    <Link to="/all" className={MORE_CLASS}>
                        Open the list
                    </Link>
                ) : (
                    <Link to="/p/$project" params={{ project }} className={MORE_CLASS}>
                        Open the list
                    </Link>
                )
            }
        />
    );
}
