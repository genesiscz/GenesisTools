/** The small marks the views share: a tag and a blocked count. */
import { cn } from "@ui/vitrinka/core/cn";
import { Ban } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { BlockersPopover } from "./Blockers";

export interface TagChipProps {
    name: string;
    /** A CSS colour or a theme token ("var(--chart-2)"); absent draws the neutral dot. */
    color?: string;
    onClick?(): void;
    /** A trailing control, such as the remove button of a picker. */
    children?: ReactNode;
    className?: string;
}

const CHIP =
    "inline-flex h-5 max-w-48 items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 text-xs text-foreground";

export function TagChip({ name, color, onClick, children, className }: TagChipProps) {
    const dot = (
        <span
            aria-hidden="true"
            className="size-1.5 flex-none rounded-full"
            style={{ background: color ?? "var(--muted-foreground)" }}
        />
    );
    const label = <span className="min-w-0 truncate">{name}</span>;

    if (onClick !== undefined) {
        return (
            <span className={cn(CHIP, className)}>
                <button
                    type="button"
                    className="inline-flex min-w-0 items-center gap-1 hover:underline"
                    onClick={onClick}
                >
                    {dot}
                    {label}
                </button>
                {children}
            </span>
        );
    }

    return (
        <span className={cn(CHIP, className)}>
            {dot}
            {label}
            {children}
        </span>
    );
}

const BADGE =
    "work-tone-danger inline-flex h-5 flex-none items-center gap-1 rounded border border-current/40 px-1.5 text-xs";

/**
 * "Blocked by 2": open items that block this one. Nothing at 0. With the item's ref the badge is a button that lists
 * the blockers with their state (M3-4).
 */
export function BlockedBadge({ blockedBy, itemRef }: { blockedBy: number; itemRef?: string }): ReactElement | null {
    if (blockedBy <= 0) {
        return null;
    }

    const title = blockedBy === 1 ? "One open item blocks this one" : `${blockedBy} open items block this one`;
    const face = (
        <>
            <Ban aria-hidden="true" className="size-3" />
            Blocked{blockedBy > 1 ? ` by ${blockedBy}` : ""}
        </>
    );

    return itemRef === undefined ? (
        <span className={BADGE} title={title}>
            {face}
        </span>
    ) : (
        <BlockersPopover itemRef={itemRef} className={BADGE} title={title}>
            {face}
        </BlockersPopover>
    );
}
