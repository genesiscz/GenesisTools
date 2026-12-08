/**
 * A search for an item by title or ref, through the `list` method. It shows the first 20 items before any typing
 * (W1-39), and names the project of an item from another project (W1-42). The caller names the refs that cannot be
 * picked (the item itself and everything below it, for a parent), so the picker refuses them before the server does.
 * `ItemPicker` is the panel; `ItemPickerPopover` puts it under a trigger button.
 */
import { LoadingRows } from "@app/work/ui/components/notes";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { workQuery } from "@app/work/ui/lib/hooks";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@ui/vitrinka/atoms/input";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { Check } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

export interface ItemPickerProps {
    /** The project the person works in; with no typing the picker lists its items. */
    project?: string;
    /** Search every project, not only `project`. */
    allProjects?: boolean;
    /** Refs that cannot be picked. */
    exclude?: string[];
    /** A promise that rejects keeps the picker open with the reason. */
    onPick(ref: string): unknown;
    /** Several picks; the list stays open and marks each pick. */
    multi?: boolean;
    /** The field's name for a screen reader. */
    label?: string;
    /** Why an excluded ref cannot be picked. */
    blockedNote?: string;
    /** False while the excluded refs load: nothing can be picked yet. */
    ready?: boolean;
    autoFocus?: boolean;
}

const SEARCH_DELAY_MS = 200;
const SHOWN = 20;

interface Match {
    ref: string;
    title: string;
    state: string;
    project?: string;
}

/** The list answers plain rows, or the columns a caller asked for; the picker reads the plain ones. */
function matchesOf(data: WorkResults["list"] | undefined): Match[] {
    return (data ?? []).flatMap((row) =>
        typeof row.ref === "string" && typeof row.title === "string" && typeof row.state === "string"
            ? [
                  {
                      ref: row.ref,
                      title: row.title,
                      state: row.state,
                      ...(typeof row.project === "string" ? { project: row.project } : {}),
                  },
              ]
            : []
    );
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function ItemPicker({
    project,
    allProjects = false,
    exclude,
    onPick,
    multi = false,
    label = "Find an item",
    blockedNote = "Cannot be picked here",
    ready = true,
    autoFocus = true,
}: ItemPickerProps) {
    const [typed, setTyped] = useState("");
    const [q, setQ] = useState("");
    const [picked, setPicked] = useState<string[]>([]);
    const [error, setError] = useState<unknown>(null);

    // One read per pause in typing, not one per key.
    useEffect(() => {
        const timer = setTimeout(() => setQ(typed.trim()), SEARCH_DELAY_MS);
        return () => clearTimeout(timer);
    }, [typed]);

    const scope = allProjects || project === undefined ? {} : { project };
    const found = useQuery(workQuery("list", q === "" ? { ...scope, limit: SHOWN } : { ...scope, q, limit: SHOWN }));
    const rows = matchesOf(found.data);
    const blocked = new Set(exclude ?? []);

    const pick = async (ref: string): Promise<void> => {
        setError(null);

        try {
            await onPick(ref);

            if (multi) {
                setPicked((list) => (list.includes(ref) ? list.filter((other) => other !== ref) : [...list, ref]));
            }
        } catch (failure) {
            setError(failure);
        }
    };

    return (
        <div className="flex flex-col gap-2" data-e2e="work-item-picker">
            <Input
                size="sm"
                value={typed}
                aria-label={label}
                autoFocus={autoFocus}
                placeholder={allProjects ? "Search every project by title or ref" : "Search by title or ref"}
                onChange={(event) => setTyped(event.target.value)}
            />
            {!ready ? (
                <p className="px-1 text-xs text-muted-foreground">Reading what is below this item.</p>
            ) : found.isPending ? (
                <LoadingRows />
            ) : found.isError ? (
                <p className="px-1 text-xs work-tone-danger" role="alert">
                    {messageOf(found.error)}
                </p>
            ) : rows.length === 0 ? (
                <p className="px-1 text-xs text-muted-foreground">
                    {q === "" ? "No items yet." : "No item matches. Try fewer words or a ref."}
                </p>
            ) : (
                <ul className="flex max-h-72 flex-col overflow-auto" aria-label={q === "" ? "Recent items" : "Matches"}>
                    {rows.map((row) => {
                        const refused = blocked.has(row.ref);
                        const elsewhere = row.project !== undefined && row.project !== project;
                        return (
                            <li key={row.ref}>
                                <button
                                    type="button"
                                    className="work-row gap-2 rounded disabled:cursor-not-allowed disabled:opacity-60"
                                    disabled={refused}
                                    aria-pressed={multi ? picked.includes(row.ref) : undefined}
                                    title={refused ? blockedNote : undefined}
                                    onClick={() => void pick(row.ref)}
                                >
                                    <StateGlyph state={row.state} />
                                    <span className="work-ref">{row.ref}</span>
                                    <span className="work-row-title">{row.title}</span>
                                    {elsewhere && (
                                        <span className="max-w-28 flex-none truncate rounded bg-muted px-1.5 text-xs text-muted-foreground">
                                            {row.project}
                                        </span>
                                    )}
                                    {refused && <span className="text-xs text-muted-foreground">{blockedNote}</span>}
                                    {multi && picked.includes(row.ref) && (
                                        <Check
                                            aria-hidden="true"
                                            className="size-3.5 flex-none text-muted-foreground"
                                        />
                                    )}
                                </button>
                            </li>
                        );
                    })}
                </ul>
            )}
            {error !== null && (
                <p className="px-1 text-xs work-tone-danger" role="alert">
                    {messageOf(error)}
                </p>
            )}
        </div>
    );
}

export interface ItemPickerPopoverProps {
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
    project?: string;
    allProjects?: boolean;
}

/** The picker under a trigger button; a pick closes it, a refused pick keeps it open with the store's reason. */
export function ItemPickerPopover({
    label,
    trigger,
    blocked,
    blockedNote,
    ready = true,
    onPick,
    onOpenChange,
    project,
    allProjects,
}: ItemPickerPopoverProps) {
    const [open, setOpen] = useState(false);

    const change = (next: boolean): void => {
        setOpen(next);
        onOpenChange?.(next);
    };

    return (
        <Popover open={open} onOpenChange={change}>
            <PopoverTrigger asChild>{trigger}</PopoverTrigger>
            <PopoverContent className="flex w-96 flex-col gap-2 p-2" aria-label={label}>
                {open && (
                    <ItemPicker
                        label={label}
                        project={project}
                        allProjects={allProjects}
                        exclude={blocked === undefined ? undefined : [...blocked]}
                        blockedNote={blockedNote}
                        ready={ready}
                        onPick={async (ref) => {
                            await onPick(ref);
                            change(false);
                        }}
                    />
                )}
            </PopoverContent>
        </Popover>
    );
}
