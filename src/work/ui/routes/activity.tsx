import { ActivityPage, type ActivitySearch } from "@app/work/ui/features/activity/ActivityPage";
import { parseBucket } from "@app/work/ui/features/activity/activity-model";
import { usePageSearch } from "@app/work/ui/lib/search";
import { createFileRoute } from "@tanstack/react-router";

function text(value: unknown): string | undefined {
    if (typeof value === "number" && Number.isInteger(value)) {
        return String(value);
    }

    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A place in the journal: a sequence number or a time. */
function moment(value: string | undefined): string | undefined {
    return value !== undefined && (/^\d+$/.test(value) || !Number.isNaN(Date.parse(value))) ? value : undefined;
}

/** A filter that does not parse is dropped, so an old link still opens. */
function parseActivitySearch(search: Record<string, unknown>): ActivitySearch {
    const out: ActivitySearch = {};
    const project = text(search.project);
    const actor = text(search.actor);
    const what = parseBucket(search.what);
    const item = text(search.item);
    const since = moment(text(search.since));

    if (project !== undefined) {
        out.project = project;
    }

    if (actor !== undefined) {
        out.actor = actor;
    }

    if (what !== undefined) {
        out.what = what;
    }

    if (item !== undefined) {
        out.item = item;
    }

    if (since !== undefined) {
        out.since = since;
    }

    return out;
}

/** The changes feed with filters (M3-9). */
export const Route = createFileRoute("/activity")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parseActivitySearch,
    component: Activity,
});

function Activity() {
    const search = usePageSearch(Route.useSearch(), parseActivitySearch);
    const navigate = Route.useNavigate();

    return (
        <div className="work-scroll">
            <ActivityPage
                search={search}
                onSearchChange={(patch) =>
                    void navigate({ search: (prev) => parseActivitySearch({ ...prev, ...patch }), replace: true })
                }
            />
        </div>
    );
}
