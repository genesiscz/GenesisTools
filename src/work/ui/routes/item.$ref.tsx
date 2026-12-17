import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { PageReadingColumn } from "@app/work/ui/features/detail/sizing";
import { useItem } from "@app/work/ui/lib/hooks";
import { createFileRoute, Link, useCanGoBack, useRouter } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";

export const Route = createFileRoute("/item/$ref")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    component: ItemPage,
});

/**
 * An item on its own page. A bar above it names the item's project and leads back: to the list the person came
 * from when there is one, else to the project.
 */
function ItemPage() {
    const { ref } = Route.useParams();
    const navigate = Route.useNavigate();
    const router = useRouter();
    const canGoBack = useCanGoBack();
    const read = useItem(ref).data;
    const project = read?.item.project;

    return (
        <div className="work-scroll work-scroll-item">
            <PageReadingColumn>
                {/* The page's one heading; the title itself is an editable field below. */}
                <h1 className="sr-only">{read?.item.title ?? ref}</h1>
                {project !== undefined && (
                    <nav className="work-bar" aria-label="Where this item belongs">
                        {canGoBack ? (
                            <button
                                type="button"
                                className="work-link inline-flex items-center gap-1"
                                onClick={() => router.history.back()}
                            >
                                <ArrowLeft className="size-3.5" aria-hidden="true" />
                                Back to {project}
                            </button>
                        ) : (
                            <Link
                                to="/p/$project"
                                params={{ project }}
                                className="work-link inline-flex items-center gap-1"
                            >
                                <ArrowLeft className="size-3.5" aria-hidden="true" />
                                {project}
                            </Link>
                        )}
                    </nav>
                )}
                <ItemPanel
                    itemRef={ref}
                    host="page"
                    onOpenItem={(next) => {
                        void navigate({ to: "/item/$ref", params: { ref: next } });
                    }}
                />
            </PageReadingColumn>
        </div>
    );
}
