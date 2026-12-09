import { CalendarPage, type CalendarSearch } from "@app/work/ui/features/views/CalendarPage";
import { createFileRoute } from "@tanstack/react-router";

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function day(value: unknown): string | undefined {
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;
}

/** A value that does not parse is dropped, so an old link still opens. */
function parse(raw: Record<string, unknown>): CalendarSearch {
    const at = day(raw.at);
    const project = text(raw.project);
    const item = text(raw.item);
    return {
        ...(raw.mode === "week" ? { mode: "week" as const } : {}),
        ...(at === undefined ? {} : { at }),
        ...(project === undefined ? {} : { project }),
        ...(raw.closed === true || raw.closed === "true" ? { closed: true } : {}),
        ...(item === undefined ? {} : { item }),
    };
}

/** The calendar by due day (M2-16). */
export const Route = createFileRoute("/calendar")({
    validateSearch: parse,
    component: Page,
});

function Page() {
    const search = Route.useSearch();
    const navigate = Route.useNavigate();

    return (
        <CalendarPage
            search={search}
            onSearchChange={(patch) => void navigate({ search: (prev) => parse({ ...prev, ...patch }), replace: true })}
        />
    );
}
