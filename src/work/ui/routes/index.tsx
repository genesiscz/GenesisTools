import { OverviewPage } from "@app/work/ui/features/overview/OverviewPage";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/")({
    component: () => (
        <div className="work-scroll">
            <OverviewPage />
        </div>
    ),
});
