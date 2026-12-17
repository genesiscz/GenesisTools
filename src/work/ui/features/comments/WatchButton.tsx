/**
 * Watch an item or an epic (M3-23): its changes, and the changes below a watched epic, reach the bell and the
 * overview's "Watching" list.
 */
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import { Button } from "@ui/vitrinka/atoms/button";
import { Eye, EyeOff } from "lucide-react";

export function WatchButton({
    itemRef,
    project,
    watching,
    compact = false,
}: {
    itemRef: string;
    project: string;
    watching: boolean;
    /** Only the eye, for a bar that keeps its room for the title; the name and the title still say the state. */
    compact?: boolean;
}) {
    const watch = useWorkWrite("watch");
    const label = watching ? "Stop watching this item" : "Watch this item: its changes reach the bell and the overview";

    return (
        <Button
            size="sm"
            variant="ghost"
            className="flex-none gap-1 px-1.5"
            aria-pressed={watching}
            aria-label={watching ? "Watching" : "Watch"}
            title={watch.error instanceof Error ? watch.error.message : label}
            reason={watch.isPending ? "Saving…" : undefined}
            data-e2e="work-watch"
            onClick={() => watch.mutate({ params: { ref: itemRef, on: !watching }, call: { project }, undo: false })}
        >
            {watching ? (
                <Eye className="size-3.5" aria-hidden="true" />
            ) : (
                <EyeOff className="size-3.5 opacity-60" aria-hidden="true" />
            )}
            {!compact && <span className="text-xs">{watching ? "Watching" : "Watch"}</span>}
        </Button>
    );
}
