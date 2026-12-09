import { stateFace, toneClass } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";

/** The mark of a state. The colour is on the mark; the word beside it keeps its line's ink. */
export function StateGlyph({ state, className }: { state: string; className?: string }) {
    const face = stateFace(state);
    const Icon = face.icon;

    return (
        <span
            className={cn("work-glyph", toneClass(face.tone), className)}
            title={face.label}
            role="img"
            aria-label={face.label}
        >
            <Icon className="size-3.5" />
        </span>
    );
}
