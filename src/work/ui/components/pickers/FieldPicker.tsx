/**
 * A field whose value is picked from a list, in a form (the New item dialog, W-19): a label above, a trigger with the
 * look and the chevron of the form's other lists (the kit's select), and a line under it that says why it cannot change
 * now. The trigger opens the app's own picker (a Combobox, the person picker, the item picker), never a browser list.
 */
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ChevronDown } from "lucide-react";
import { type ButtonHTMLAttributes, forwardRef, type ReactNode, useId } from "react";

const TRIGGER =
    "flex min-h-[var(--arc-control-height-md)] w-full min-w-0 items-center justify-between gap-[var(--arc-space-3)] rounded-[var(--arc-radius-control)] border border-[var(--arc-border)] bg-[var(--arc-surface)] px-[var(--arc-space-3)] text-start text-[length:var(--arc-text-sm)] text-[var(--arc-foreground)] outline-none hover:border-[var(--arc-border-strong)] hover:bg-[var(--arc-surface-muted)] focus-visible:border-[var(--arc-border-strong)] aria-expanded:border-[var(--arc-border-strong)] aria-expanded:bg-[var(--arc-surface-muted)] disabled:cursor-not-allowed disabled:opacity-50";

/** The trigger of a picked field: the value (a label, a name) and the chevron. */
export const FieldTrigger = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>(
    function FieldTrigger({ className, children, type = "button", ...props }, ref) {
        return (
            <button ref={ref} type={type} className={cn(TRIGGER, className)} {...props}>
                <span className="flex min-w-0 flex-1 items-center gap-2 truncate">{children}</span>
                <ChevronDown
                    size={16}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    className="flex-none text-[var(--arc-text-muted)]"
                />
            </button>
        );
    }
);

export interface PickFieldProps {
    label: string;
    /** A line under the field: why it is locked, or what the value will do. */
    note?: ReactNode;
    /** The picker, with a FieldTrigger as its trigger; it gets the label's id. */
    children: (labelId: string) => ReactNode;
}

/** The label, the picker and its line, spaced as the kit's own fields. */
export function PickField({ label, note, children }: PickFieldProps) {
    const id = useId();

    return (
        <div className="grid min-w-0 gap-[var(--arc-space-2)]">
            <span id={id} className="text-[length:var(--arc-text-sm)] font-medium">
                {label}
            </span>
            {children(id)}
            {note !== undefined && note !== null && (
                <span className="text-[length:var(--arc-text-xs)] text-[var(--arc-text-muted)]">{note}</span>
            )}
        </div>
    );
}
