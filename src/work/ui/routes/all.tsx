import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { BulkActions } from "@app/work/ui/features/filters/BulkActions";
import { GridView } from "@app/work/ui/features/grid/GridView";
import { TimelineView } from "@app/work/ui/features/timeline/TimelineView";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { parseWorkSearch, patchWorkSearch, type WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { createFileRoute } from "@tanstack/react-router";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";

/**
 * Every project in one grid (M2-1, the owner's request): the same tree and list as one project, one level deeper,
 * with each project as the first level, the projects menu, a Project column and grouping by project.
 */
export const Route = createFileRoute("/all")({
    validateSearch: parseWorkSearch,
    component: AllProjects,
});

const GRID_VIEWS = ["tree", "list", "timeline"] as const;
type GridViewName = (typeof GRID_VIEWS)[number];
const VIEW_LABEL: Record<GridViewName, string> = { tree: "Tree", list: "List", timeline: "Timeline" };

function AllProjects() {
    const urlSearch = Route.useSearch();
    const navigate = Route.useNavigate();
    const { settings } = useWorkSettings();
    const search: WorkSearch =
        urlSearch.closed === undefined && settings.showClosed ? { ...urlSearch, closed: true } : urlSearch;
    const view: GridViewName = search.view === "list" || search.view === "timeline" ? search.view : "tree";

    const onSearchChange = (patch: Partial<WorkSearch>): void => {
        void navigate({
            search: (prev) => patchWorkSearch(prev, patch),
            replace: settings.tab.filterHistory !== "push",
        });
    };

    const onOpenItem = (ref: string): void => {
        if (settings.detailPlacement === "page") {
            void navigate({ to: "/item/$ref", params: { ref } });
            return;
        }

        void navigate({ search: (prev) => patchWorkSearch(prev, { item: ref }) });
    };

    const viewProps: WorkViewProps = { project: "", search, onSearchChange, onOpenItem };

    return (
        <div className="work-page">
            <div className="work-bar">
                <SegmentedControl
                    label="View"
                    value={view}
                    onValueChange={(next) => {
                        const picked = GRID_VIEWS.find((value) => value === next);

                        if (picked !== undefined) {
                            onSearchChange({ view: picked });
                        }
                    }}
                    options={GRID_VIEWS.map((value) => ({ value, label: VIEW_LABEL[value] }))}
                />
                <BulkActions project="" />
            </div>
            <div className="work-body">
                <div className="work-main">
                    {view === "timeline" ? (
                        <TimelineView {...viewProps} />
                    ) : (
                        <GridView {...viewProps} mode={view} allProjects />
                    )}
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
