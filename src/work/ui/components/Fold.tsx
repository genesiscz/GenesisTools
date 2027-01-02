/**
 * A line that opens: its name and what stands in it now, and the rest under it after a press. The control (a switch)
 * stays in the line, so the usual change needs no opening. What is under it is made only while it is open.
 */
import { cn } from "@ui/vitrinka/core/cn";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useId } from "react";

interface FoldProps {
    title: string;
    /** What stands in it now, in a few words. */
    summary?: ReactNode;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    control?: ReactNode;
    /** A line that shows whether it is open or not: what went wrong. */
    status?: ReactNode;
    /** The title is a heading of the page. */
    heading?: boolean;
    children: ReactNode;
}

export function Fold({ title, summary, open, onOpenChange, control, status, heading = false, children }: FoldProps) {
    const id = useId();
    const Line = heading ? "h2" : "div";

    return (
        <div data-fold={open ? "open" : "closed"}>
            <div className="flex items-center gap-3 px-[var(--work-pad-x)] hover:bg-[var(--work-wash)]">
                <Line className="m-0 flex min-w-0 flex-1 tracking-[inherit]">
                    <button
                        type="button"
                        className="flex min-w-0 flex-1 items-start gap-2 rounded-sm py-2.5 text-start"
                        aria-expanded={open}
                        aria-controls={open ? `${id}-body` : undefined}
                        aria-labelledby={`${id}-title`}
                        aria-describedby={summary === undefined ? undefined : `${id}-summary`}
                        onClick={() => onOpenChange(!open)}
                    >
                        <ChevronRight
                            aria-hidden="true"
                            className={cn(
                                "mt-0.5 size-4 flex-none text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
                                open && "rotate-90"
                            )}
                        />
                        <span className="min-w-0">
                            <span id={`${id}-title`} className="block text-[0.8125rem] leading-5 font-medium">
                                {title}
                            </span>
                            {summary !== undefined && (
                                <span
                                    id={`${id}-summary`}
                                    className="block text-[0.75rem] leading-4 font-normal text-muted-foreground [overflow-wrap:anywhere]"
                                >
                                    {summary}
                                </span>
                            )}
                        </span>
                    </button>
                </Line>
                {control !== undefined && <div className="flex-none">{control}</div>}
            </div>
            {status !== undefined && (
                <div className="ps-[calc(var(--work-pad-x)+1.5rem)] pe-[var(--work-pad-x)] empty:hidden">{status}</div>
            )}
            {open && (
                <div
                    id={`${id}-body`}
                    className="ps-[calc(var(--work-pad-x)+1.5rem)] pe-[var(--work-pad-x)] pt-1 pb-4"
                    data-fold-body=""
                >
                    {children}
                </div>
            )}
        </div>
    );
}
