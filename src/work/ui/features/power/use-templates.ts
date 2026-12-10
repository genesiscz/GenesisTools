/**
 * The saved templates on the server ("work.templates"), read once and written whole with the revision read, so two
 * tabs that change the list at once do not overwrite each other silently.
 */
import { isMissingMethod } from "@app/work/ui/lib/api";
import { workQuery, writeWork } from "@app/work/ui/lib/hooks";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseTemplates, type TemplatesDoc, WORK_TEMPLATES_KEY, type WorkTemplate } from "./templates";

export interface TemplatesState {
    saved: WorkTemplate[];
    /** False until the server answered; the built-ins are there from the start. */
    loaded: boolean;
    save: (next: WorkTemplate[]) => Promise<void>;
}

export function useTemplates(): TemplatesState {
    const client = useQueryClient();
    const query = useQuery({
        ...workQuery("uiGet", { keys: [WORK_TEMPLATES_KEY] }),
        staleTime: 30_000,
        retry: (count, error) => !isMissingMethod(error) && count < 2,
    });
    const entry = query.data?.values[WORK_TEMPLATES_KEY] ?? null;

    return {
        saved: parseTemplates(entry?.value),
        loaded: !query.isPending,
        save: async (next) => {
            const value: TemplatesDoc = { v: 1, templates: next };
            await writeWork(client, "uiSet", {
                params: { key: WORK_TEMPLATES_KEY, value, ifRev: entry?.rev ?? 0 },
                undo: false,
            });
        },
    };
}
