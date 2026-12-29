import { BUILTIN_VIEWS, nodeMatchesView, viewMatches } from "@app/work/ui/features/filters/filters";
import { useGridOutline } from "@app/work/ui/features/grid/data";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { Check } from "lucide-react";
import { useMemo } from "react";

/** How many rows a view shows, or undefined when only the store can say. */
function countIn(nodes: readonly OutlineNode[], search: Partial<WorkSearch>): number | undefined {
    let count = 0;

    for (const node of nodes) {
        // The head of a project on the page across projects is no item.
        if (node.type === "project") {
            continue;
        }

        const hit = nodeMatchesView(node, search);

        if (hit === undefined) {
            return undefined;
        }

        count += hit ? 1 : 0;
    }

    return count;
}

/**
 * The quick views are in the Views menu of the one toolbar (D27), so this row of tabs draws nothing. The routes
 * still mount it.
 */
export function QuickViews(_props: WorkViewProps) {
    return null;
}

/**
 * The built-in views as rows of the Views menu, with their counts: the ones the settings pick come first, in their
 * order (M2-22), then the others.
 */
export function BuiltinViews({
    project,
    search,
    onApply,
}: {
    project: string;
    search: WorkSearch;
    onApply: (view: Partial<WorkSearch>) => void;
}) {
    const today = useMemo(() => new Date(), []);
    const all = useGridOutline(
        project,
        { under: search.under, closed: search.closed, projects: search.projects },
        project === ""
    );
    const nodes = all.data?.nodes;
    const { settings } = useWorkSettings(project);
    const picked = settings.quickViews.flatMap((id) => BUILTIN_VIEWS.filter((view) => view.id === id));
    const views = [...picked, ...BUILTIN_VIEWS.filter((view) => !picked.includes(view))];

    return (
        <>
            {views.map((view) => {
                const viewSearch = view.search(today);
                const shown = viewMatches(viewSearch, search);
                const count = nodes === undefined ? undefined : countIn(nodes, viewSearch);

                return (
                    <button
                        key={view.id}
                        type="button"
                        className="work-row border-0"
                        aria-current={shown ? "true" : undefined}
                        onClick={() => onApply(shown ? {} : viewSearch)}
                    >
                        <span className="work-row-title">{view.name}</span>
                        {count !== undefined && <span className="work-count">{count}</span>}
                        {shown && <Check className="size-3.5 text-primary" aria-label="Shown now" />}
                    </button>
                );
            })}
        </>
    );
}
