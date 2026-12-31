import { AskPage } from "@app/work/ui/features/ask/AskPage";
import { createFileRoute } from "@tanstack/react-router";

/** One question to everything on this Mac. */
export const Route = createFileRoute("/ask")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: (raw: Record<string, unknown>): { q?: string } =>
        typeof raw.q === "string" && raw.q.trim() !== "" ? { q: raw.q } : {},
    component: Page,
});

function Page() {
    const { q } = Route.useSearch();
    const navigate = Route.useNavigate();
    return <AskPage question={q} onAsk={(next) => void navigate({ search: next === undefined ? {} : { q: next } })} />;
}
