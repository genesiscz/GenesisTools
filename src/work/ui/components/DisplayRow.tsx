/**
 * One row of a Display menu (the board's, the timeline's): what the choice is, one line of what it does, and its
 * control beside them.
 */
import type { ReactNode } from "react";

export function DisplayRow({ label, detail, children }: { label: string; detail: string; children: ReactNode }) {
    return (
        <div className="grid gap-1.5 text-sm">
            <span>
                <span className="block font-medium">{label}</span>
                <span className="block text-xs text-muted-foreground">{detail}</span>
            </span>
            <span className="flex items-center gap-2">{children}</span>
        </div>
    );
}
