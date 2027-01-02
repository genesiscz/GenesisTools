import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { FilterBar } from "@app/work/ui/features/filters/FilterBar";
import { FILTER_KEYS } from "@app/work/ui/features/filters/filters";
import { ALL_PROJECTS_SCOPE, GridView } from "@app/work/ui/features/grid/GridView";
import { TimelineView } from "@app/work/ui/features/timeline/TimelineView";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { useItemLinkOpensPage } from "@app/work/ui/lib/item-link";
import { useForgetListOrder } from "@app/work/ui/lib/list-order";
import { parseWorkSearch, patchWorkSearch, usePageSearch, type WorkSearch } from "@app/work/ui/lib/search";
import { SettingsProjectContext, useWorkSettings } from "@app/work/ui/lib/settings";
import { createFileRoute } from "@tanstack/react-router";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";

/**
 * Every project in one grid (M2-1, the owner's request): the same tree and list as one project, one level deeper,
 * with each project as the first level, the projects menu, a Project column and grouping by project. Its filter bar is
 * the project page's: a filter in the address (an Overview link such as "4 overdue") shows as a chip with its x.
 */
export const Route = createFileRoute("/all")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parseWorkSearch,
    component: AllProjects,
});

const GRID_VIEWS = ["tree", "list", "timeline"] as const;
type GridViewName = (typeof GRID_VIEWS)[number];
const VIEW_LABEL: Record<GridViewName, string> = { tree: "Tree", list: "List", timeline: "Timeline" };

/** A change of these keys is a step Back can undo, as on a project page; the cursor, the sort and the open item replace. */
const STEP_KEYS: ReadonlySet<string> = new Set<string>(["view", ...FILTER_KEYS].filter((key) => key !== "q"));

/** The labels of this page follow the settings of its own scope, as its list does. */
function AllProjects() {
    return (
        <SettingsProjectContext.Provider value={ALL_PROJECTS_SCOPE}>
            <AllProjectsPage />
        </SettingsProjectContext.Provider>
    );
}

function AllProjectsPage() {
    const urlSearch = usePageSearch(Route.useSearch(), parseWorkSearch);
    const navigate = Route.useNavigate();
    const { settings } = useWorkSettings();
    const search: WorkSearch =
        urlSearch.closed === undefined && settings.showClosed ? { ...urlSearch, closed: true } : urlSearch;
    const view: GridViewName = search.view === "list" || search.view === "timeline" ? search.view : "tree";

    const onSearchChange = (patch: Partial<WorkSearch>): void => {
        // The text query is one step when it starts; each settled word after that replaces it.
        const step =
            Object.keys(patch).some((key) => STEP_KEYS.has(key)) ||
            (urlSearch.q === undefined && patch.q !== undefined);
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

    const viewProps: WorkViewProps = { project: "", search, onSearchChange, onOpenItem };

    useItemLinkOpensPage(search.item);
    useForgetListOrder(view);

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
                <FilterBar {...viewProps} />
            </div>
            <div className="work-body">
                <div className="work-main" id="work-items" tabIndex={-1}>
                    {view === "timeline" ? (
                        <TimelineView {...viewProps} />
                    ) : (
                        <GridView {...viewProps} mode={view} allProjects />
                    )}
                </div>
                {search.item !== undefined && settings.detailPlacement === "drawer" && (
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
