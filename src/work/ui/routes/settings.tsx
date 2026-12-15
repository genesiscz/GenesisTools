import { SettingsPage } from "@app/work/ui/features/settings/SettingsPage";
import { createFileRoute } from "@tanstack/react-router";

interface SettingsSearch {
    /** The words the page search keeps rows by. */
    q?: string;
}

/** A value that does not parse is dropped, so an old link still opens. */
function parse(raw: Record<string, unknown>): SettingsSearch {
    return typeof raw.q === "string" && raw.q !== "" ? { q: raw.q } : {};
}

export const Route = createFileRoute("/settings")({
    validateSearch: parse,
    component: Page,
});

function Page() {
    const search = Route.useSearch();
    const navigate = Route.useNavigate();

    return (
        <div className="work-scroll">
            <SettingsPage
                query={search.q ?? ""}
                onQueryChange={(q) => void navigate({ search: parse({ q }), replace: true })}
            />
        </div>
    );
}
