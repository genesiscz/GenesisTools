import { BUILTIN_VIEWS, nodeMatchesView, viewMatches, viewPatch } from "@app/work/ui/features/filters/filters";
import { useGridOutline } from "@app/work/ui/features/grid/data";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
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

/** One row of tabs: each applies its view, the shown one is marked and a second press clears it. */
export function QuickViews({ project, search, onSearchChange }: WorkViewProps) {
    const today = useMemo(() => new Date(), []);
    const all = useGridOutline(
        project,
        { under: search.under, closed: search.closed, projects: search.projects },
        project === ""
    );
    const nodes = all.data?.nodes;
    // The tabs the settings pick, in their order (M2-22); the Settings page changes them.
    const { settings } = useWorkSettings(project);
    const tabs = settings.quickViews.flatMap((id) => BUILTIN_VIEWS.filter((view) => view.id === id));

    return (
        <nav
            className="flex flex-wrap items-center gap-1 px-1 pb-1"
            aria-label="Quick views"
            data-e2e="work-quick-views"
        >
            {tabs.map((view) => {
                const viewSearch = view.search(today);
                const shown = viewMatches(viewSearch, search);
                const count = nodes === undefined ? undefined : countIn(nodes, viewSearch);

                return (
                    <button
                        key={view.id}
                        type="button"
                        aria-pressed={shown}
                        className={cn(
                            "rounded-md px-2 py-0.5 text-xs",
                            shown
                                ? "bg-[var(--work-wash-strong)] font-medium text-foreground"
                                : "text-muted-foreground hover:text-foreground"
                        )}
                        onClick={() => onSearchChange(viewPatch(shown ? {} : viewSearch))}
                    >
                        {view.name}
                        {count !== undefined && <span className="work-count ms-1">{count}</span>}
                    </button>
                );
            })}
        </nav>
    );
}
