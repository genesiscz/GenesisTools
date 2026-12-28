import { WorkersPage } from "@app/work/ui/features/overview/WorkersPage";
import { parseWorkersSearch } from "@app/work/ui/features/overview/workers-filter";
import { usePageSearch } from "@app/work/ui/lib/search";
import { createFileRoute } from "@tanstack/react-router";

/** Who holds what, since when, and which sessions are gone (M3-11), with the filter of round 4 (point 6). */
export const Route = createFileRoute("/workers")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parseWorkersSearch,
    component: Workers,
});

function Workers() {
    const search = usePageSearch(Route.useSearch(), parseWorkersSearch);
    const navigate = Route.useNavigate();

    return (
        <div className="work-scroll">
            <WorkersPage
                search={search}
                onSearchChange={(patch) =>
                    void navigate({ search: (prev) => parseWorkersSearch({ ...prev, ...patch }), replace: true })
                }
            />
        </div>
    );
}
