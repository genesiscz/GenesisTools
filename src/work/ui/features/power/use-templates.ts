/**
 * The saved templates on the server ("work.templates"), read once and written whole with the revision read, so two
 * tabs that change the list at once do not overwrite each other silently.
 */
import { callWork, isMissingMethod, unwrapWork } from "@app/work/ui/lib/api";
import { workQuery, writeWork } from "@app/work/ui/lib/hooks";
import type { UndoResult } from "@app/work/ui/lib/undo";
import { SafeJSON } from "@genesiscz/utils/json";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parseTemplates, type TemplatesDoc, WORK_TEMPLATES_KEY, type WorkTemplate } from "./templates";

export interface TemplatesState {
    saved: WorkTemplate[];
    /** False until the server answered; the built-ins are there from the start. */
    loaded: boolean;
    save: (next: WorkTemplate[]) => Promise<void>;
    /** Takes a save back: each template it changed returns, unless it changed again since. */
    revert: (written: readonly WorkTemplate[], before: readonly WorkTemplate[]) => Promise<UndoResult>;
}

/**
 * The list after the undo of a save that turned `before` into `written`, on top of the list as it is now. Only a
 * template still as the save left it (or still gone) goes back; one changed since stays and is named.
 */
export function templatesBack({
    current,
    written,
    before,
}: {
    current: readonly WorkTemplate[];
    written: readonly WorkTemplate[];
    before: readonly WorkTemplate[];
}): { next: WorkTemplate[]; kept: string[] } {
    const next = [...current];
    const kept: string[] = [];
    const find = (list: readonly WorkTemplate[], id: string) => list.find((entry) => entry.id === id);
    const same = (left: WorkTemplate | undefined, right: WorkTemplate | undefined) =>
        SafeJSON.stringify(left ?? null) === SafeJSON.stringify(right ?? null);

    for (const id of new Set([...written, ...before].map((entry) => entry.id))) {
        const wrote = find(written, id);
        const old = find(before, id);
        const now = find(current, id);

        if (same(wrote, old) || same(now, old)) {
            continue;
        }

        if (!same(now, wrote)) {
            kept.push(`the template "${(now ?? wrote ?? old)?.name}"`);
            continue;
        }

        const at = next.findIndex((entry) => entry.id === id);

        if (old === undefined) {
            next.splice(at, 1);
        } else if (at === -1) {
            next.splice(Math.min(before.indexOf(old), next.length), 0, old);
        } else {
            next[at] = old;
        }
    }

    return { next, kept };
}

export function useTemplates(): TemplatesState {
    const client = useQueryClient();
    const query = useQuery({
        ...workQuery("uiGet", { keys: [WORK_TEMPLATES_KEY] }),
        staleTime: 30_000,
        retry: (count, error) => !isMissingMethod(error) && count < 2,
    });
    const entry = query.data?.values[WORK_TEMPLATES_KEY] ?? null;

    const put = async (next: WorkTemplate[], ifRev: number): Promise<void> => {
        const value: TemplatesDoc = { v: 1, templates: next };
        await writeWork(client, "uiSet", { params: { key: WORK_TEMPLATES_KEY, value, ifRev }, undo: false });
    };

    return {
        saved: parseTemplates(entry?.value),
        loaded: !query.isPending,
        save: (next) => put(next, entry?.rev ?? 0),
        revert: async (written, before) => {
            // Read again: the revision this render holds is the one from before the save being taken back.
            const reply = unwrapWork("uiGet", await callWork("uiGet", { keys: [WORK_TEMPLATES_KEY] }));
            const fresh = reply.values[WORK_TEMPLATES_KEY] ?? null;
            const back = templatesBack({ current: parseTemplates(fresh?.value), written, before });
            await put(back.next, fresh?.rev ?? 0);
            return { kept: back.kept };
        },
    };
}
