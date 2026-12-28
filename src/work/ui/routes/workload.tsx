import { WorkloadPage, type WorkloadSearch } from "@app/work/ui/features/views/WorkloadPage";
import { WORKLOAD_VIEWS, WORKLOAD_WEEKS } from "@app/work/ui/features/views/workload-model";
import { usePageSearch } from "@app/work/ui/lib/search";
import { isIsoDay } from "@genesiscz/utils/date";
import { createFileRoute } from "@tanstack/react-router";

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function day(value: unknown): string | undefined {
    return typeof value === "string" && isIsoDay(value) ? value : undefined;
}

function whole(value: unknown, allowed: readonly number[]): number | undefined {
    const number = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    return allowed.includes(number) ? number : undefined;
}

/** A value that does not parse is dropped, so an old link still opens. */
function parse(raw: Record<string, unknown>): WorkloadSearch {
    const from = day(raw.from);
    const weeks = whole(raw.weeks, WORKLOAD_WEEKS);
    const capacity =
        typeof raw.capacity === "number" || typeof raw.capacity === "string" ? Number(raw.capacity) : Number.NaN;
    const project = text(raw.project);
    const person = text(raw.person);
    const item = text(raw.item);
    const view = WORKLOAD_VIEWS.find((value) => value === raw.view);
    return {
        ...(view === undefined ? {} : { view }),
        ...(raw.by === "for" ? { by: "for" as const } : {}),
        ...(from === undefined ? {} : { from }),
        ...(weeks === undefined ? {} : { weeks }),
        ...(Number.isFinite(capacity) && capacity > 0 && capacity <= 168 ? { capacity } : {}),
        ...(project === undefined ? {} : { project }),
        ...(person === undefined ? {} : { person }),
        ...(item === undefined ? {} : { item }),
    };
}

/** Estimated hours per person per week (M2-17, M3-25), open items per person, and the open work with no plan (round 4). */
export const Route = createFileRoute("/workload")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parse,
    component: Page,
});

function Page() {
    const search = usePageSearch(Route.useSearch(), parse);
    const navigate = Route.useNavigate();

    return (
        <WorkloadPage
            search={search}
            onSearchChange={(patch) => void navigate({ search: (prev) => parse({ ...prev, ...patch }), replace: true })}
        />
    );
}
