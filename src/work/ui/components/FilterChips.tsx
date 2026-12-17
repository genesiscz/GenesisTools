/**
 * The filters a list was opened with, as chips that each clear one, and "Clear the filters" for all of them (principle
 * 17): the Activity and the Workers pages show the same row, so a filter that came with a link is seen and undone in
 * one click.
 */
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { X } from "lucide-react";
import type { ReactNode } from "react";

export interface FilterChip {
    /** The address parameter the chip stands for. */
    key: string;
    /** The filter's word, as the control above names it: "Who", "Project". */
    label: string;
    value: ReactNode;
    /** The value in words, for the clear button's label. */
    words: string;
    onClear: () => void;
}

export function FilterChips({
    chips,
    onClearAll,
    count,
    children,
    className,
}: {
    chips: readonly FilterChip[];
    onClearAll: () => void;
    /** "3 of 12 workers": what the filters leave. */
    count?: ReactNode;
    /** More words for the row (a warning about the data). */
    children?: ReactNode;
    className?: string;
}) {
    if (chips.length === 0 && count === undefined && children === undefined) {
        return null;
    }

    return (
        <div
            className={cn(
                "flex flex-wrap items-center gap-2 px-[var(--work-pad-x)] py-2 text-[0.75rem] text-muted-foreground",
                className
            )}
            data-filter-chips
        >
            {count !== undefined && <span data-filter-count>{count}</span>}
            {chips.map((chip) => (
                <span
                    key={chip.key}
                    className="inline-flex h-6 min-w-0 max-w-80 items-center gap-1.5 rounded-md border border-[var(--work-hairline)] ps-2 pe-0.5 text-foreground"
                    data-filter-chip={chip.key}
                >
                    <span className="flex-none text-muted-foreground">{chip.label}</span>
                    <span className="inline-flex min-w-0 items-center truncate">{chip.value}</span>
                    <button
                        type="button"
                        className="flex size-5 flex-none items-center justify-center rounded text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground"
                        aria-label={`Clear ${chip.label}: ${chip.words}`}
                        title={`Clear ${chip.label}: ${chip.words}`}
                        onClick={chip.onClear}
                    >
                        <X aria-hidden="true" className="size-3" />
                    </button>
                </span>
            ))}
            {children}
            {chips.length > 0 && (
                <button type="button" className="work-link py-0" onClick={onClearAll} data-filter-clear>
                    Clear the filters
                </button>
            )}
        </div>
    );
}
