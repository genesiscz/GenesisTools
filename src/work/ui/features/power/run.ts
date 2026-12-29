/**
 * The writes of the power dialogs: one `batch` per action with one request id, one refresh after it and one undo
 * entry that drops what it made (the store has no delete), plus the shared "Open" of a new item.
 */
import { callWork, newRequestId, WorkCallError } from "@app/work/ui/lib/api";
import { workKeys, writeWorkLoose } from "@app/work/ui/lib/hooks";
import { parseWorkSearch, patchWorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { pushUndo, UNDO_NOTE_MS, type UndoEntry, type UndoResult, workUndo } from "@app/work/ui/lib/undo";
import type { Diagnostic } from "@genesiscz/utils/output/reply";
import type { QueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { toast } from "sonner";
import { type BatchCall, madeIds } from "./replies";

/** The id of the undo stack's note: a power note takes its place, so one note offers both Open and Undo. */
const UNDO_NOTE_ID = "work-undo";
export const UNDO_DROP_WHY = "Created by mistake; undone in the dashboard (dropped, not deleted).";

export interface BatchRun {
    project: string;
    calls: readonly BatchCall[];
    /** The undo note: "Created 3 items". */
    label: (ids: readonly string[]) => string;
    /** More to take back than the made items, run before they are dropped (a split puts the source text back). */
    alsoUndo?: (replies: unknown) => Promise<UndoResult>;
}

/** What a batch made, and the undo entry it pushed (none when it made nothing), for the note's own Undo. */
export interface BatchMade {
    ids: string[];
    undo?: UndoEntry;
}

/**
 * Runs the batch and records its undo. A refused call stops the batch: the error carries the store's reasons, and
 * `failedCall` reads which call it was, so the dialog can name the row.
 */
export async function runBatch(client: QueryClient, run: BatchRun): Promise<BatchMade> {
    const calls = run.calls.map((call) => ({ method: call.method, params: call.params }));

    try {
        const reply = await callWork("batch", { calls }, { project: run.project, request: newRequestId() });

        if (!reply.ok) {
            throw new WorkCallError("batch", reply.diagnostics);
        }

        const ids = madeIds(reply.data, run.calls);

        if (ids.length === 0) {
            return { ids };
        }

        const drop = () =>
            writeWorkLoose(client, "drop", { refs: [...ids], why: UNDO_DROP_WHY }, { project: run.project });
        const undo: UndoEntry = {
            label: run.label(ids),
            undo: async () => {
                const result = await run.alsoUndo?.(reply.data);
                await drop();
                return result;
            },
        };
        pushUndo(undo);
        return { ids, undo };
    } finally {
        void client.invalidateQueries({ queryKey: workKeys.all });
    }
}

/** The 1-based number of the call a stopped batch names ("Call 3 (add) failed"). */
export function failedCall(diagnostics: readonly Diagnostic[]): number | undefined {
    for (const diagnostic of diagnostics) {
        const match = /^Call (\d+) /.exec(diagnostic.message);

        if (match !== null) {
            return Number(match[1]);
        }
    }

    return undefined;
}

/** The store's reasons as one line, the "batch stopped" line first: the failure family's words of a refusal. */
export { refusalWords as reasonsOf } from "@app/work/ui/components/Failure";

/** Opens an item where the person reads items: beside the view, or on its own page (the create dialog's rule). */
export function useOpenItem(): (ref: string, project: string) => void {
    const navigate = useNavigate();
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    const { settings } = useWorkSettings();

    return (ref, project) => {
        if (settings.detailPlacement === "page") {
            void navigate({ to: "/item/$ref", params: { ref } });
            return;
        }

        const here = /^\/p\/[^/]+\/?$/.test(pathname) && pathname.startsWith(`/p/${encodeURIComponent(project)}`);
        void navigate({
            to: "/p/$project",
            params: { project },
            search: (prev) => patchWorkSearch(here ? parseWorkSearch(prev) : {}, { item: ref }),
        });
    };
}

/**
 * One note for a made item: what happened, Open, and Undo of the entry this write pushed (`undo`). The note takes back
 * its own write, never a later one.
 */
export function madeNote(text: string, open?: () => void, undo?: UndoEntry): void {
    toast.success(text, {
        id: UNDO_NOTE_ID,
        duration: UNDO_NOTE_MS,
        action: open === undefined ? undefined : { label: "Open", onClick: open },
        cancel: undo === undefined ? undefined : { label: "Undo", onClick: () => void workUndo.undo(undo) },
    });
}
