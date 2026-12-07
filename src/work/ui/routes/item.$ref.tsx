import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/item/$ref")({
    component: ItemPage,
});

function ItemPage() {
    const { ref } = Route.useParams();
    const navigate = Route.useNavigate();

    return (
        <div className="work-scroll">
            <ItemPanel
                itemRef={ref}
                host="page"
                onOpenItem={(next) => {
                    void navigate({ to: "/item/$ref", params: { ref: next } });
                }}
            />
        </div>
    );
}
