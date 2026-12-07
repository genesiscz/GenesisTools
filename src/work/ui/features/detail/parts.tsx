/** Small parts the sections of the item detail share: a row of the properties, an inline editor, a date. */

import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { useItem } from "@app/work/ui/lib/hooks";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Input } from "@ui/vitrinka/atoms/input";
import { type ReactNode, useRef, useState } from "react";

/** The store's own words for a refused write, small enough to sit under a field. */
export function InlineError({ error }: { error: unknown }) {
    if (error === null || error === undefined) {
        return null;
    }

    return (
        <p className="mt-1 text-xs work-tone-danger" role="alert">
            {error instanceof Error ? error.message : String(error)}
        </p>
    );
}

/** One row of the properties: the label, then the value or its control. */
export function PropRow({ label, field, children }: { label: string; field: string; children: ReactNode }) {
    return (
        <div className="contents" data-field={field}>
            <dt className="py-1 text-[0.8125rem] text-muted-foreground">{label}</dt>
            <dd className="min-w-0 py-1 text-[0.8125rem] break-words">{children}</dd>
        </div>
    );
}

/** A quiet line for an empty part: what is missing and how to fill it. */
/** The look of rendered markdown in the panel: lists keep their markers, code is monospace. */
export const MARKDOWN_CLASS =
    "text-[0.8125rem] [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5 [&_p+p]:mt-2 [&_pre]:overflow-x-auto [&_code]:font-mono [&_code]:text-xs [&_a]:underline";

export function Hint({ children }: { children: ReactNode }) {
    return <p className="text-[0.8125rem] text-muted-foreground">{children}</p>;
}

const WHEN = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });

/** A time in the person's own zone; the stored value is its title. */
export function When({ ts }: { ts: string }) {
    const date = new Date(ts);
    return (
        <time className="work-ref" dateTime={ts} title={ts}>
            {Number.isNaN(date.getTime()) ? ts : WHEN.format(date)}
        </time>
    );
}

interface InlineTextProps {
    /** The accessible name of the field. */
    label: string;
    value: string;
    placeholder: string;
    onSave: (next: string) => Promise<unknown>;
    type?: "text" | "date" | "number";
    className?: string;
    /** How the value reads when it is not edited; default the value itself. */
    display?: ReactNode;
}

/**
 * A value that turns into a field on a press. Enter or leaving the field saves, Escape keeps the old value. A
 * refused save keeps the field open with the store's words under it.
 */
export function InlineText({ label, value, placeholder, onSave, type = "text", className, display }: InlineTextProps) {
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(value);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<unknown>(null);
    // Escape unmounts the field; a blur that follows must not save the draft it threw away.
    const cancelled = useRef(false);

    const start = (): void => {
        cancelled.current = false;
        setDraft(value);
        setError(null);
        setEditing(true);
    };

    const save = async (): Promise<void> => {
        if (cancelled.current || saving) {
            return;
        }

        if (draft.trim() === value.trim()) {
            setEditing(false);
            return;
        }

        setSaving(true);

        try {
            await onSave(draft.trim());
            setEditing(false);
            setError(null);
        } catch (failure) {
            setError(failure);
        } finally {
            setSaving(false);
        }
    };

    if (!editing) {
        return (
            <>
                <button
                    type="button"
                    className={cn(
                        "-mx-1 max-w-full rounded px-1 text-start hover:bg-[var(--work-wash)] focus-visible:outline-2",
                        className
                    )}
                    aria-label={`${label}: ${value || placeholder}. Press to edit`}
                    onClick={start}
                >
                    {value.length > 0 ? (
                        (display ?? value)
                    ) : (
                        <span className="text-muted-foreground">{placeholder}</span>
                    )}
                </button>
                <InlineError error={error} />
            </>
        );
    }

    return (
        <div className="min-w-0">
            <Input
                // The field appears because the person asked for it, so it takes the focus.
                autoFocus
                size="sm"
                type={type}
                value={draft}
                aria-label={label}
                disabled={saving}
                onChange={(event) => setDraft(event.target.value)}
                onBlur={() => void save()}
                onKeyDown={(event) => {
                    if (event.key === "Enter") {
                        event.preventDefault();
                        void save();
                    }

                    if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        cancelled.current = true;
                        setEditing(false);
                        setError(null);
                    }
                }}
            />
            <InlineError error={error} />
        </div>
    );
}

/** A reference to another item: its state, its ref and its title, which open it. */
export function ItemLine({
    itemRef,
    onOpenItem,
    trailing,
    known,
}: {
    itemRef: string;
    onOpenItem: (ref: string) => void;
    trailing?: ReactNode;
    /** The row when the caller already has it; else the line reads the item. */
    known?: { state: string; title: string };
}) {
    const read = useItem(known === undefined ? itemRef : undefined);
    const state = known?.state ?? read.data?.item.state;
    const title = known?.title ?? read.data?.item.title;

    return (
        <div className="work-row gap-2 px-0" data-ref={itemRef}>
            {state !== undefined ? <StateGlyph state={state} /> : <span className="work-glyph" />}
            <button
                type="button"
                className="work-row-title text-start hover:underline"
                onClick={() => onOpenItem(itemRef)}
            >
                <span className="work-ref me-2">{itemRef}</span>
                {title ?? (read.isError ? "Not readable" : "")}
            </button>
            {trailing}
        </div>
    );
}
