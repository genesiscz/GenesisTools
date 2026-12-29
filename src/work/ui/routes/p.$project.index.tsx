import { ProjectGlance } from "@app/work/ui/features/blocks";
import { BoardView } from "@app/work/ui/features/board/BoardView";
import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { FilterBar } from "@app/work/ui/features/filters/FilterBar";
import { FILTER_KEYS } from "@app/work/ui/features/filters/filters";
import { QuickViews } from "@app/work/ui/features/filters/QuickViews";
import { GridView } from "@app/work/ui/features/grid/GridView";
import { TimelineView } from "@app/work/ui/features/timeline/TimelineView";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import {
    parseWorkSearch,
    patchWorkSearch,
    usePageSearch,
    WORK_VIEWS,
    type WorkSearch,
    type WorkView,
} from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { createFileRoute, Link } from "@tanstack/react-router";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import type { ReactNode } from "react";

export const Route = createFileRoute("/p/$project/")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parseWorkSearch,
    component: Workspace,
});

/** A change of these keys is a step Back can undo (W3-1, W3-2); the cursor, the sort and the open item replace. */
const STEP_KEYS: ReadonlySet<string> = new Set<string>(["view", ...FILTER_KEYS].filter((key) => key !== "q"));

const VIEW_LABEL: Record<WorkView, string> = { tree: "Tree", list: "List", board: "Board", timeline: "Timeline" };

const VIEW_BODY: Record<WorkView, (props: WorkViewProps) => ReactNode> = {
    tree: (props) => <GridView {...props} mode="tree" />,
    list: (props) => <GridView {...props} mode="list" />,
    board: (props) => <BoardRoute {...props} />,
    timeline: (props) => <TimelineView {...props} />,
};

/**
 * A card of the board always opens the item's own page: the board has no room for a panel beside its lanes, so the
 * `detailPlacement` setting does not apply to it.
 */
function BoardRoute(props: WorkViewProps) {
    const navigate = Route.useNavigate();
    const openPage = (ref: string): void => void navigate({ to: "/item/$ref", params: { ref } });
    return <BoardView {...props} onOpenItem={openPage} />;
}

function Workspace() {
    const { project } = Route.useParams();
    const urlSearch = usePageSearch(Route.useSearch(), parseWorkSearch);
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
        // The setting can make every filter change a Back step (M2-29).
        void navigate({
            search: (prev) => patchWorkSearch(prev, patch),
            replace: settings.tab.filterHistory === "push" ? false : !step,
        });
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
            <ProjectGlance project={project} onOpenItem={onOpenItem} />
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
