import { ChartsPage, type ChartsSearch } from "@app/work/ui/features/views/ChartsPage";
import { CHART_WEEKS } from "@app/work/ui/features/views/charts-model";
import { usePageSearch } from "@app/work/ui/lib/search";
import { createFileRoute } from "@tanstack/react-router";

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function whole(value: unknown, allowed: readonly number[]): number | undefined {
    const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    return allowed.includes(number) ? number : undefined;
}

/** A value that does not parse is dropped, so an old link still opens. */
function parse(raw: Record<string, unknown>): ChartsSearch {
    const weeks = whole(raw.weeks, CHART_WEEKS);
    const project = text(raw.project);
    return { ...(weeks === undefined ? {} : { weeks }), ...(project === undefined ? {} : { project }) };
}

/** Throughput and cycle time from the journal (M3-28). */
export const Route = createFileRoute("/charts")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parse,
    component: Page,
});

function Page() {
    const search = usePageSearch(Route.useSearch(), parse);
    const navigate = Route.useNavigate();

    return (
        <ChartsPage
            search={search}
            onSearchChange={(patch) => void navigate({ search: (prev) => parse({ ...prev, ...patch }), replace: true })}
        />
    );
}
