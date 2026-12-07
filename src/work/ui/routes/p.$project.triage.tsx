import { TriagePage } from "@app/work/ui/features/overview/TriagePage";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/p/$project/triage")({
    component: Triage,
});

function Triage() {
    const { project } = Route.useParams();

    return (
        <div className="work-scroll">
            <TriagePage project={project} />
        </div>
    );
}
