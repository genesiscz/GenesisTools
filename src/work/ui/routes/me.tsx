import { MyWorkPage } from "@app/work/ui/features/overview/MyWorkPage";
import { type MyWorkTab, parseMyWorkTab } from "@app/work/ui/features/overview/needs-model";
import { createFileRoute } from "@tanstack/react-router";

interface MyWorkSearch {
    tab?: MyWorkTab;
}

/** Everything for the owner across projects (M2-8). */
export const Route = createFileRoute("/me")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: (search: Record<string, unknown>): MyWorkSearch => {
        const tab = parseMyWorkTab(search.tab);
        return tab === undefined ? {} : { tab };
    },
    component: MyWork,
});

function MyWork() {
    const { tab } = Route.useSearch();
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
