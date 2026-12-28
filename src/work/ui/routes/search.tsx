import { SearchPage, type SearchPageSearch } from "@app/work/ui/features/views/SearchPage";
import { usePageSearch } from "@app/work/ui/lib/search";
import { createFileRoute } from "@tanstack/react-router";

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** A value that does not parse is dropped, so an old link still opens. */
function parse(raw: Record<string, unknown>): SearchPageSearch {
    const q = text(raw.q);
    const project = text(raw.project);
    const item = text(raw.item);
    return {
        ...(q === undefined ? {} : { q }),
        ...(project === undefined ? {} : { project }),
        ...(raw.closed === true || raw.closed === "true" ? { closed: true } : {}),
        ...(item === undefined ? {} : { item }),
    };
}

/** Search every project with snippets and highlights (M2-20). */
export const Route = createFileRoute("/search")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parse,
    component: Page,
});

function Page() {
    const search = usePageSearch(Route.useSearch(), parse);
    const navigate = Route.useNavigate();

    return (
        <SearchPage
            search={search}
            onSearchChange={(patch) => void navigate({ search: (prev) => parse({ ...prev, ...patch }), replace: true })}
        />
    );
}
