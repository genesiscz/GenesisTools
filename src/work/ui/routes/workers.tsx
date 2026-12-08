import { WorkersPage } from "@app/work/ui/features/overview/WorkersPage";
import { createFileRoute } from "@tanstack/react-router";

/** Who holds what, since when, and which sessions are gone (M3-11). */
export const Route = createFileRoute("/workers")({
    component: () => (
        <div className="work-scroll">
            <WorkersPage />
        </div>
    ),
});
