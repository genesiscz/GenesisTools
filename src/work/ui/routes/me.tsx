import { MyWorkPage } from "@app/work/ui/features/overview/MyWorkPage";
import { type MyWorkTab, parseMyWorkTab } from "@app/work/ui/features/overview/needs-model";
import { usePageSearch } from "@app/work/ui/lib/search";
import { createFileRoute } from "@tanstack/react-router";

interface MyWorkSearch {
    tab?: MyWorkTab;
}

/** Everything for the owner across projects (M2-8). */
export const Route = createFileRoute("/me")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: parse,
    component: MyWork,
});

function parse(search: Record<string, unknown>): MyWorkSearch {
    const tab = parseMyWorkTab(search.tab);
    return tab === undefined ? {} : { tab };
}

function MyWork() {
    const { tab } = usePageSearch(Route.useSearch(), parse);
    const navigate = Route.useNavigate();

    return (
        <div className="work-scroll">
            <MyWorkPage
                tab={tab ?? "active"}
                onTab={(next) => void navigate({ search: next === "active" ? {} : { tab: next }, replace: true })}
            />
        </div>
    );
}
