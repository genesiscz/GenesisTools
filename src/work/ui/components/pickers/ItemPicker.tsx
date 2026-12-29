/**
 * A search for an item by title or ref, through the `list` method. It shows the first 20 items before any typing
 * (W1-39), and names the project of an item from another project (W1-42). The caller names the refs that cannot be
 * picked (the item itself and everything below it, for a parent), so the picker refuses them before the server does.
 * `ItemPicker` is the panel; `ItemPickerPopover` puts it under a trigger button.
 */
import { InlineError, ReadError } from "@app/work/ui/components/Failure";
import { LabelChip } from "@app/work/ui/components/LabelChip";
import { LoadingRows } from "@app/work/ui/components/notes";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { workQuery } from "@app/work/ui/lib/hooks";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@ui/vitrinka/atoms/input";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { Check } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";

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
    const [active, setActive] = useState(0);
    // Enter came before the search for the typed words answered: the first hit is picked when it does.
    const pending = useRef(false);

    // One read per pause in typing, not one per key.
    useEffect(() => {
        const timer = setTimeout(() => setQ(typed.trim()), SEARCH_DELAY_MS);
        return () => clearTimeout(timer);
    }, [typed]);

    const scope = allProjects || project === undefined ? {} : { project };
    const found = useQuery(workQuery("list", q === "" ? { ...scope, limit: SHOWN } : { ...scope, q, limit: SHOWN }));
    const rows = matchesOf(found.data);
    const blocked = new Set(exclude ?? []);

    const open = rows.filter((row) => !blocked.has(row.ref));
    const current = open[Math.min(active, open.length - 1)]?.ref;
    const stale = typed.trim() !== q || found.isPlaceholderData || found.isPending;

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

    const first = open[0]?.ref;
    useEffect(() => {
        if (pending.current && !stale && ready) {
            pending.current = false;

            if (first !== undefined) {
                void pick(first);
            }
        }
    });

    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey) {
            return;
        }

        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            setActive((index) => Math.max(0, Math.min(open.length - 1, index + step)));
        } else if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();

            if (stale || !ready) {
                pending.current = true;
                setQ(typed.trim());
            } else if (current !== undefined) {
                void pick(current);
            }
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
                onChange={(event) => {
                    pending.current = false;
                    setActive(0);
                    setTyped(event.target.value);
                }}
                onKeyDown={onKeyDown}
            />
            {!ready ? (
                <p className="px-1 text-xs text-muted-foreground">Reading what is below this item.</p>
            ) : found.isPending ? (
                <LoadingRows />
            ) : found.data === undefined ? (
                <ReadError read={found} className="m-0 px-1" />
            ) : rows.length === 0 ? (
                <p className="px-1 text-xs text-muted-foreground">
                    {q === "" ? "No items yet." : "No item matches. Try fewer words or a ref."}
                </p>
            ) : (
                <ul className="flex max-h-72 flex-col overflow-auto" aria-label={q === "" ? "Recent items" : "Matches"}>
                    {/* A search that fails again keeps the rows it found last, under a line that says so (Y-01). */}
                    {found.isError && (
                        <li>
                            <ReadError read={found} className="m-0 px-1" />
                        </li>
                    )}
                    {rows.map((row) => {
                        const refused = blocked.has(row.ref);
                        const elsewhere = row.project !== undefined && row.project !== project;
                        return (
                            <li key={row.ref}>
                                <button
                                    type="button"
                                    className={`work-row gap-2 rounded disabled:cursor-not-allowed disabled:opacity-60 ${row.ref === current ? "bg-accent text-accent-foreground" : ""}`}
                                    ref={
                                        row.ref === current
                                            ? (element) => element?.scrollIntoView({ block: "nearest" })
                                            : undefined
                                    }
                                    data-active={row.ref === current || undefined}
                                    disabled={refused}
                                    aria-pressed={multi ? picked.includes(row.ref) : undefined}
                                    title={refused ? blockedNote : `${row.title}\n${row.ref}`}
                                    onClick={() => void pick(row.ref)}
                                >
                                    <StateGlyph state={row.state} />
                                    {/* The title first; the ref after it gives way first, whole (principle 14). */}
                                    <span className="inline-flex h-[1lh] min-w-0 flex-1 flex-wrap items-baseline gap-x-2 overflow-clip text-start">
                                        <span className="min-w-0 max-w-full truncate">{row.title}</span>
                                        <span className="work-ref flex-none">{row.ref}</span>
                                    </span>
                                    {elsewhere && row.project !== undefined && (
                                        <LabelChip kind="project" value={row.project} className="max-w-28 flex-none" />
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
            {error !== null && <InlineError error={error} typed={false} className="m-0 px-1" />}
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
