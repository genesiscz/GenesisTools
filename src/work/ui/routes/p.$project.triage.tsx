import { TriagePage } from "@app/work/ui/features/overview/TriagePage";
import { createFileRoute } from "@tanstack/react-router";

interface TriageSearch {
    /** The item open beside the triage list. */
    item?: string;
}

export const Route = createFileRoute("/p/$project/triage")({
    validateSearch: (search: Record<string, unknown>): TriageSearch =>
        typeof search.item === "string" && search.item.length > 0 ? { item: search.item } : {},
    component: Triage,
});

function Triage() {
    const { project } = Route.useParams();
    const { item } = Route.useSearch();
    const navigate = Route.useNavigate();

    return (
        <div className="work-page">
            <TriagePage
                project={project}
                item={item}
                onOpenItem={(ref) => void navigate({ search: ref === undefined ? {} : { item: ref } })}
            />
        </div>
    );
}
