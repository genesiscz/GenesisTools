import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Star } from "lucide-react";
import { type PinKind, useFavorites } from "./pins";

/** A star that pins an item, a project or a saved view to the sidebar, or takes the pin away. */
export function PinButton({ kind, pinRef, label }: { kind: PinKind; pinRef: string; label: string }) {
    const { isPinned, toggle } = useFavorites();
    const on = isPinned(kind, pinRef);
    const words = on ? `Unpin ${label}` : `Pin ${label} to the sidebar`;

    return (
        <button
            type="button"
            aria-pressed={on}
            aria-label={words}
            title={words}
            data-pin={on ? "on" : "off"}
            className="rounded-sm p-0.5 text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground"
            onClick={(event) => {
                event.stopPropagation();
                void toggle(kind, pinRef);
            }}
        >
            <Star className={cn("size-3.5", on && "fill-current work-tone-warn")} />
        </button>
    );
}
