import { WaitsPage } from "@app/work/ui/features/waits/WaitsPage";
import { createFileRoute } from "@tanstack/react-router";

/** Whom the owner waits for, by person, with a reminder to copy. */
export const Route = createFileRoute("/waits")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: (raw: Record<string, unknown>): { who?: string; ref?: string } => ({
        ...(typeof raw.who === "string" && raw.who.trim() !== "" ? { who: raw.who } : {}),
        ...(typeof raw.ref === "string" && raw.ref !== "" ? { ref: raw.ref } : {}),
    }),
    component: Page,
});

function Page() {
    const { who, ref } = Route.useSearch();
    return (
        <div className="work-scroll">
            <WaitsPage who={who} itemRef={ref} />
        </div>
    );
}
