import { OverviewPage } from "@app/work/ui/features/overview/OverviewPage";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    component: () => (
        <div className="work-scroll">
            <OverviewPage />
        </div>
    ),
});
