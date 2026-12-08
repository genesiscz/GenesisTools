import { BoardView } from "@app/work/ui/features/board/BoardView";
import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { FilterBar } from "@app/work/ui/features/filters/FilterBar";
import { FILTER_KEYS } from "@app/work/ui/features/filters/filters";
import { QuickViews } from "@app/work/ui/features/filters/QuickViews";
import { GridView } from "@app/work/ui/features/grid/GridView";
import { TimelineView } from "@app/work/ui/features/timeline/TimelineView";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { parseWorkSearch, patchWorkSearch, WORK_VIEWS, type WorkSearch, type WorkView } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { createFileRoute, Link } from "@tanstack/react-router";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import type { ReactNode } from "react";

export const Route = createFileRoute("/p/$project/")({
    validateSearch: parseWorkSearch,
    component: Workspace,
});

/** A change of these keys is a step Back can undo (W3-1, W3-2); the cursor, the sort and the open item replace. */
const STEP_KEYS: ReadonlySet<string> = new Set<string>(["view", ...FILTER_KEYS].filter((key) => key !== "q"));

const VIEW_LABEL: Record<WorkView, string> = { tree: "Tree", list: "List", board: "Board", timeline: "Timeline" };

const VIEW_BODY: Record<WorkView, (props: WorkViewProps) => ReactNode> = {
    tree: (props) => <GridView {...props} mode="tree" />,
    list: (props) => <GridView {...props} mode="list" />,
    board: (props) => <BoardView {...props} />,
    timeline: (props) => <TimelineView {...props} />,
};

function Workspace() {
    const { project } = Route.useParams();
    const urlSearch = Route.useSearch();
    const navigate = Route.useNavigate();
    const { settings } = useWorkSettings();
    // The setting shows closed items where the address does not say; `closed=false` in the address hides them.
    const search: WorkSearch =
        urlSearch.closed === undefined && settings.showClosed ? { ...urlSearch, closed: true } : urlSearch;
    const view = search.view ?? settings.defaultView;

    const onSearchChange = (patch: Partial<WorkSearch>): void => {
        // The text query is one step when it starts; each settled word after that replaces it.
        const step =
            Object.keys(patch).some((key) => STEP_KEYS.has(key)) ||
            (urlSearch.q === undefined && patch.q !== undefined);
        void navigate({ search: (prev) => patchWorkSearch(prev, patch), replace: !step });
    };

    const onOpenItem = (ref: string): void => {
        if (settings.detailPlacement === "page") {
            void navigate({ to: "/item/$ref", params: { ref } });
            return;
        }

        void navigate({ search: (prev) => patchWorkSearch(prev, { item: ref }) });
    };

    const viewProps: WorkViewProps = { project, search, onSearchChange, onOpenItem };

    return (
        <div className="work-page">
            {/* One Tab from the top reaches the items, past the bar (W2-52). */}
            <a
                href="#work-items"
                className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:rounded focus:bg-background focus:px-3 focus:py-2"
                onClick={(event) => {
                    event.preventDefault();
                    document.getElementById("work-items")?.focus();
                }}
            >
                Skip to the items
            </a>
            <div className="work-bar">
                <SegmentedControl
                    label="View"
                    value={view}
                    onValueChange={(next) => {
                        const picked = WORK_VIEWS.find((value) => value === next);

                        if (picked !== undefined) {
                            onSearchChange({ view: picked });
                        }
                    }}
                    options={WORK_VIEWS.map((value) => ({ value, label: VIEW_LABEL[value] }))}
                />
                <FilterBar {...viewProps} />
                <Link to="/p/$project/triage" params={{ project }} className="work-link">
                    Triage
                </Link>
            </div>
            <QuickViews {...viewProps} />
            <div className="work-body">
                <div className="work-main" id="work-items" tabIndex={-1}>
                    {VIEW_BODY[view](viewProps)}
                </div>
                {search.item !== undefined && settings.detailPlacement !== "modal" && (
                    <aside className="work-detail" aria-label="Item detail">
                        <ItemPanel
                            itemRef={search.item}
                            host="drawer"
                            onClose={() => onSearchChange({ item: undefined })}
                            onOpenItem={onOpenItem}
                        />
                    </aside>
                )}
                {/* The modal host draws its own layer over the view, so it sits outside the side column. */}
                {search.item !== undefined && settings.detailPlacement === "modal" && (
                    <ItemPanel
                        itemRef={search.item}
                        host="modal"
                        onClose={() => onSearchChange({ item: undefined })}
                        onOpenItem={onOpenItem}
                    />
                )}
            </div>
        </div>
    );
}
