import { stateFace, toneClass } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { ItemState } from "@genesiscz/utils/work/model/vocab";
import { Check, RotateCcw } from "lucide-react";
import type { ReactNode } from "react";

const RING = <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />;

/** One shape per state, so a state reads without its colour. */
const SHAPES: Record<ItemState, ReactNode> = {
    spotted: (
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.4 2.3" />
    ),
    open: RING,
    active: (
        <>
            {RING}
            <path d="M8 4.5a3.5 3.5 0 0 1 0 7z" fill="currentColor" />
        </>
    ),
    fixed: (
        <>
            {RING}
            <path d="M8 8V4.5a3.5 3.5 0 1 1-3.5 3.5z" fill="currentColor" />
        </>
    ),
    done: (
        <>
            {RING}
            <Check x={4} y={4} width={8} height={8} strokeWidth={4} />
        </>
    ),
    dropped: (
        <>
            {RING}
            <path d="M5 11l6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </>
    ),
    reopened: <RotateCcw x={1} y={1} width={14} height={14} strokeWidth={2} />,
};

function shapeOf(state: string): ReactNode {
    return Object.hasOwn(SHAPES, state) ? SHAPES[state as ItemState] : RING;
}

/** The mark of a state. The colour is on the mark; the word beside it keeps its line's ink. */
export function StateGlyph({ state, className }: { state: string; className?: string }) {
    const face = stateFace(state);

    return (
        <span
            className={cn("work-glyph", toneClass(face.tone), className)}
            title={face.label}
            role="img"
            aria-label={face.label}
            data-state-shape={state}
        >
            <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden="true">
                {shapeOf(state)}
            </svg>
        </span>
    );
}
