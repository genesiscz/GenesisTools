/**
 * One line that says typed text waits (W-01): what it is and since when, with Restore where it is not on screen and
 * Discard. The text, the acceptance, a comment's edit, the proof and the comment box use it.
 */
import { formatDate } from "@app/work/ui/lib/dates";
import type { KeptField } from "@app/work/ui/lib/drafts";
import { Button } from "@ui/vitrinka/atoms/button";
import { RotateCcw, Trash2 } from "lucide-react";

export interface DraftLineProps {
    /** What waits, before its time: "Not saved yet: your edit from", "Not sent yet: your comment from". */
    words: string;
    /** When it was kept last (ISO). */
    ts: string;
    /** Opens the editor with the draft; absent when the draft is already in the field. */
    onRestore?: () => void;
    /** Throws the draft away. */
    onDiscard: () => void;
    /** What Discard does, for its tooltip. */
    discardTitle?: string;
    e2e?: string;
}

export function DraftLine({ words, ts, onRestore, onDiscard, discardTitle, e2e = "work-draft" }: DraftLineProps) {
    return (
        <div
            className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--work-hairline)] px-2 py-1 text-xs"
            data-e2e={e2e}
        >
            <span className="text-muted-foreground">
                {words} {formatDate(ts, "dayTime")}.
            </span>
            {onRestore !== undefined && (
                <Button size="sm" variant="ghost" onClick={onRestore}>
                    <RotateCcw className="size-3.5" aria-hidden="true" />
                    Restore
                </Button>
            )}
            <Button size="sm" variant="ghost" title={discardTitle} onClick={onDiscard}>
                <Trash2 className="size-3.5" aria-hidden="true" />
                Discard
            </Button>
        </div>
    );
}

/**
 * The line of a field kept with `useKeptField`: shown while the field holds words kept from an earlier visit (Escape, a
 * click outside, a close, a reload), with Discard to empty it. The verb dialogs, the grid's state menu, the bulk bar,
 * the Workers page and triage use it.
 */
export function KeptLine({
    field,
    words,
    discardTitle = "Empty the field",
    e2e,
}: {
    field: Pick<KeptField, "kept" | "clear">;
    /** What waits, before its time: "Not sent yet: your proof from". */
    words: string;
    discardTitle?: string;
    e2e?: string;
}) {
    if (field.kept === undefined) {
        return null;
    }

    return (
        <DraftLine
            words={words}
            ts={field.kept.ts}
            onDiscard={field.clear}
            discardTitle={discardTitle}
            {...(e2e !== undefined ? { e2e } : {})}
        />
    );
}
