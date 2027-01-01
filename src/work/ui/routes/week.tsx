import { WeekPage, type WeekSearch } from "@app/work/ui/features/week/WeekPage";
import { usePageSearch } from "@app/work/ui/lib/search";
import { isIsoDay } from "@genesiscz/utils/date";
import { createFileRoute } from "@tanstack/react-router";

function parse(raw: Record<string, unknown>): WeekSearch {
    return {
        ...(typeof raw.from === "string" && isIsoDay(raw.from) ? { from: raw.from } : {}),
        ...(raw.nocal === true || raw.nocal === "true" ? { nocal: true } : {}),
        ...(typeof raw.item === "string" && raw.item !== "" ? { item: raw.item } : {}),
    };
}

/** Plan your week. */
export const Route = createFileRoute("/week")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parse,
    component: Page,
});

function Page() {
    const search = usePageSearch(Route.useSearch(), parse);
    const navigate = Route.useNavigate();

    return <WeekPage search={search} onSearch={(next) => void navigate({ search: parse({ ...next }) })} />;
}
