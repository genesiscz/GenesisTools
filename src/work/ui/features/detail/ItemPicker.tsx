/**
 * A search for an item by title or ref, through the `list` method. The caller names the refs that cannot be picked
 * (the item itself and everything below it, for a parent), so the picker refuses them before the server does.
 */
import { LoadingRows } from "@app/work/ui/components/notes";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { workQuery } from "@app/work/ui/lib/hooks";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@ui/vitrinka/atoms/input";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { type ReactNode, useEffect, useState } from "react";
import { InlineError } from "./parts";

export interface ItemPickerProps {
    /** The popover's name. */
    label: string;
    /** The button that opens it. */
    trigger: ReactNode;
    /** Refs that cannot be picked, with the reason. */
    blocked?: ReadonlySet<string>;
    blockedNote?: string;
    /** False while the blocked refs load: nothing can be picked yet. */
    ready?: boolean;
    onPick: (ref: string) => Promise<unknown>;
    onOpenChange?: (open: boolean) => void;
}

const SEARCH_DELAY_MS = 200;

interface Match {
    ref: string;
    title: string;
    state: string;
}

/** The list answers plain rows, or the columns a caller asked for; the picker reads the plain ones. */
function matchesOf(data: WorkResults["list"] | undefined): Match[] {
    return (data ?? []).flatMap((row) =>
        typeof row.ref === "string" && typeof row.title === "string" && typeof row.state === "string"
            ? [{ ref: row.ref, title: row.title, state: row.state }]
            : []
    );
}

export function ItemPicker({
    label,
    trigger,
    blocked,
    blockedNote,
    ready = true,
    onPick,
    onOpenChange,
}: ItemPickerProps) {
    const [open, setOpen] = useState(false);
    const [typed, setTyped] = useState("");
    const [q, setQ] = useState("");
    const [error, setError] = useState<unknown>(null);

    // One read per pause in typing, not one per key.
    useEffect(() => {
        const timer = setTimeout(() => setQ(typed.trim()), SEARCH_DELAY_MS);
        return () => clearTimeout(timer);
    }, [typed]);

    const found = useQuery({ ...workQuery("list", { q, limit: 20 }), enabled: open && q.length >= 2 });

    const change = (next: boolean): void => {
        setOpen(next);
        onOpenChange?.(next);

        if (!next) {
            setTyped("");
            setError(null);
        }
    };

    const pick = async (ref: string): Promise<void> => {
        try {
            await onPick(ref);
            change(false);
        } catch (failure) {
            setError(failure);
        }
    };

    const rows = matchesOf(found.data);

    return (
        <Popover open={open} onOpenChange={change}>
            <PopoverTrigger asChild>{trigger}</PopoverTrigger>
            <PopoverContent className="flex w-96 flex-col gap-2 p-2" aria-label={label}>
                <Input
                    size="sm"
                    value={typed}
                    aria-label={label}
                    placeholder="Search by title or ref"
                    onChange={(event) => setTyped(event.target.value)}
                />
                {!ready ? (
                    <p className="px-1 text-xs text-muted-foreground">Reading what is below this item.</p>
                ) : q.length < 2 ? (
                    <p className="px-1 text-xs text-muted-foreground">
                        Type two letters of a title, or a part of a ref.
                    </p>
                ) : found.isPending ? (
                    <LoadingRows />
                ) : found.isError ? (
                    <InlineError error={found.error} />
                ) : rows.length === 0 ? (
                    <p className="px-1 text-xs text-muted-foreground">No item matches. Try fewer words or a ref.</p>
                ) : (
                    <ul className="flex max-h-72 flex-col overflow-auto" aria-label="Matches">
                        {rows.map((row) => {
                            const refused = blocked?.has(row.ref) === true;
                            return (
                                <li key={row.ref}>
                                    <button
                                        type="button"
                                        className="work-row gap-2 rounded disabled:cursor-not-allowed disabled:opacity-60"
                                        disabled={refused}
                                        title={refused ? blockedNote : undefined}
                                        onClick={() => void pick(row.ref)}
                                    >
                                        <StateGlyph state={row.state} />
                                        <span className="work-ref">{row.ref}</span>
                                        <span className="work-row-title">{row.title}</span>
                                        {refused && (
                                            <span className="text-xs text-muted-foreground">{blockedNote}</span>
                                        )}
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                )}
                <InlineError error={error} />
            </PopoverContent>
        </Popover>
    );
}
