import { AiUsagePage } from "@app/work/ui/features/ai-usage/AiUsagePage";
import { type AiSearch, parseAiSearch } from "@app/work/ui/features/ai-usage/ai-usage-model";
import { usePageSearch } from "@app/work/ui/lib/search";
import { createFileRoute } from "@tanstack/react-router";

/** AI usage: the runs of integrations, agents and tools, with tokens, price and time. */
export const Route = createFileRoute("/ai")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    validateSearch: (raw: Record<string, unknown>): AiSearch => parseAiSearch(raw),
    component: Page,
});

function Page() {
    const search = usePageSearch(Route.useSearch(), parseAiSearch);
    const navigate = Route.useNavigate();

    return (
        <AiUsagePage
            search={search}
            onSearchChange={(patch) =>
                void navigate({ search: (prev) => parseAiSearch({ ...prev, ...patch }), replace: true })
            }
        />
    );
}
