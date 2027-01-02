import { ReadingColumn as Column } from "@ui/components/reading-column";
import type { ReactNode } from "react";
import { usePersistedState } from "@/lib/persisted-state";

// One reading width for every page that reads long text (the Q&A feed, an Obsidian note), like the Genesis Markdown
// viewer's column: drag a grip to resize, double-click or Enter to go back to the full width. null = as wide as the page.
// The column itself is the shared one; this page keeps its width in local storage.
const WIDTH_KEY = "dd:reading-width";
const MIN_WIDTH = 420;

function parseWidth(raw: unknown): number | null {
    return typeof raw === "number" && Number.isFinite(raw) && raw >= MIN_WIDTH ? raw : null;
}

interface Props {
    children: ReactNode;
    className?: string;
}

export function ReadingColumn({ children, className }: Props) {
    const [saved, setSaved, resetSaved] = usePersistedState<number | null>(WIDTH_KEY, parseWidth, null);

    return (
        <Column
            className={`dd-reading-column${className ? ` ${className}` : ""}`}
            width={saved}
            minWidth={MIN_WIDTH}
            gripLine="bar"
            onWidthChange={(width) => {
                if (width === null) {
                    resetSaved();
                    return;
                }

                setSaved(width);
            }}
        >
            {children}
        </Column>
    );
}
