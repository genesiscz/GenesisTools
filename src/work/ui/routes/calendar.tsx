import { CalendarPage, type CalendarSearch } from "@app/work/ui/features/views/CalendarPage";
import { calendarDayKind, calendarListFilters, LIST_SORT_WORD, listSortOf } from "@app/work/ui/lib/calendar";
import { parseWorkSearch, usePageSearch } from "@app/work/ui/lib/search";
import { isIsoDay } from "@genesiscz/utils/date";
import { createFileRoute } from "@tanstack/react-router";

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

function day(value: unknown): string | undefined {
    return typeof value === "string" && isIsoDay(value) ? value : undefined;
}

/**
 * A value that does not parse is dropped, so an old link still opens. The list beside the calendar reads its search and
 * filters by the names and the rules of the other lists (V-15), its order in the grid's words, and the open day (V-08).
 */
function parse(raw: Record<string, unknown>): CalendarSearch {
    const at = day(raw.at);
    const project = text(raw.project);
    const item = text(raw.item);
    const show = calendarDayKind(raw.show);
    const sort = listSortOf(raw.sort);
    const open = day(raw.day);
    return {
        ...calendarListFilters(parseWorkSearch(raw)),
        ...(sort === undefined ? {} : { sort: LIST_SORT_WORD[sort] }),
        ...(open === undefined ? {} : { day: open }),
        ...(raw.mode === "week" ? { mode: "week" as const } : {}),
        ...(show === undefined ? {} : { show }),
        ...(at === undefined ? {} : { at }),
        ...(project === undefined ? {} : { project }),
        ...(raw.closed === true || raw.closed === "true" ? { closed: true } : {}),
        ...(item === undefined ? {} : { item }),
    };
}

/** The calendar by due day (M2-16), or by the day `show` names (round 4), with its list's state in the address. */
export const Route = createFileRoute("/calendar")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parse,
    component: Page,
});

function Page() {
    const search = usePageSearch(Route.useSearch(), parse);
    const navigate = Route.useNavigate();

    return (
        <CalendarPage
            search={search}
            onSearchChange={(patch) => void navigate({ search: (prev) => parse({ ...prev, ...patch }), replace: true })}
        />
    );
}
