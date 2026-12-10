/** Small parts the sections of the item detail share: a row of the properties, an inline editor, a date. */

import { ItemLink } from "@app/work/ui/components/ItemLink";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { formatDate } from "@app/work/ui/lib/dates";
import { useItem } from "@app/work/ui/lib/hooks";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Input } from "@ui/vitrinka/atoms/input";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";
import { middleSplit } from "./model";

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

/**
 * The look of rendered markdown in the panel: lists keep their markers, a code block sits in its own box with its own
 * scroll, and a long word, address or path wraps (each wrapped line of inline code keeps its own box). The headings of
 * the text stay at the text's own size, so every section heading of the panel stands above them and a heading inside
 * the text never reads as a field or a part of the item. They keep two levels: h1 and h2 in the body ink and semibold
 * (an h1 also opens a part of the text with a hairline and more room above), h3 to h6 medium in the quiet ink.
 */
export const MARKDOWN_CLASS = [
    "min-w-0 max-w-full text-[0.8125rem] leading-[1.6] [overflow-wrap:anywhere] [&>:first-child]:mt-0",
    "[&_p]:my-0 [&_p+p]:mt-2 [&_ul]:my-1 [&_ol]:my-1 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5",
    "[&_h1]:mt-6 [&_h1]:mb-1 [&_h1]:border-t [&_h1]:border-[var(--work-hairline)] [&_h1]:pt-3 [&_h1]:text-[0.8125rem] [&_h1]:font-semibold [&_h1]:text-foreground [&>h1:first-child]:border-t-0 [&>h1:first-child]:pt-0 [&_h1+h2]:mt-2",
    "[&_h2]:mt-4 [&_h2]:mb-0.5 [&_h2]:text-[0.8125rem] [&_h2]:font-semibold [&_h2]:text-foreground",
    "[&_:is(h3,h4,h5,h6)]:mt-3 [&_:is(h3,h4,h5,h6)]:mb-0.5 [&_:is(h3,h4,h5,h6)]:text-[0.8125rem] [&_:is(h3,h4,h5,h6)]:font-medium [&_:is(h3,h4,h5,h6)]:text-muted-foreground",
    "[&_pre]:my-2 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:border-[var(--work-hairline)] [&_pre]:bg-[var(--work-wash)] [&_pre]:p-2 [&_pre]:[overflow-wrap:normal]",
    "[&_pre_code]:whitespace-pre [&_code]:font-mono [&_code]:text-[0.75rem] [&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-[var(--work-wash-strong)] [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-px [&_:not(pre)>code]:[box-decoration-break:clone] [&_:not(pre)>code]:[-webkit-box-decoration-break:clone]",
    "[&_a]:underline [&_a]:break-all [&_img]:max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto",
].join(" ");

/**
 * The row grammar of every list in the detail (a trigger, an outside blocker, an attachment, a pointer, a pairing): a
 * hairline between rows, the text at the body size, the actions at the end of the row.
 */
export const DETAIL_LIST = "m-0 flex list-none flex-col p-0";
export const DETAIL_ROW =
    "flex min-w-0 items-start gap-2 border-t border-[var(--work-hairline)] py-1.5 text-[0.8125rem] first:border-t-0";

/** A long path or address on one line, cut in the middle; the whole text is its title and its accessible name. */
export function MiddleText({ text, className }: { text: string; className?: string }) {
    const [head, tail] = middleSplit(text);

    return (
        <span className={cn("flex min-w-0", className)} title={text}>
            <span className="min-w-0 truncate">{head}</span>
            {tail !== "" && <span className="flex-none whitespace-pre">{tail}</span>}
        </span>
    );
}

/** A quiet line for an empty part: what is missing and how to fill it. */
export function Hint({ children }: { children: ReactNode }) {
    return <p className="text-[0.8125rem] text-muted-foreground">{children}</p>;
}

/** A value that opens a picker in a popover: the value reads like text, the picker sits under it. */
export function PickerField({
    label,
    shown,
    children,
    width = "w-72",
}: {
    label: string;
    shown: ReactNode;
    children: (close: () => void) => ReactNode;
    width?: string;
}) {
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className="-mx-1 max-w-full rounded px-1 text-start hover:bg-[var(--work-wash)] focus-visible:outline-2"
                    aria-label={`${label}, change it`}
                    aria-expanded={open}
                >
                    {shown}
                </button>
            </PopoverTrigger>
            <PopoverContent className={`flex ${width} flex-col gap-2 p-2`} aria-label={label}>
                {open && children(() => setOpen(false))}
            </PopoverContent>
        </Popover>
    );
}

/** A time in the person's own zone, in the dashboard's one date format; the stored value is its title. */
export function When({ ts }: { ts: string }) {
    return (
        <time className="work-ref" dateTime={ts} title={ts}>
            {formatDate(ts, "dayTime")}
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
    /** Several lines: Enter makes a new line, Cmd or Ctrl and Enter saves. */
    multiline?: boolean;
    /** Called when the field opens, so the caller can keep the revision the edit started from. */
    onStart?: () => void;
    /** Shown under the open field, beside the store's words: a conflict, a hint. */
    note?: ReactNode;
}

/**
 * A value that turns into a field on a press. Enter or leaving the field saves, Escape keeps the old value. A
 * refused save keeps the field open with the store's words under it.
 */
export function InlineText({
    label,
    value,
    placeholder,
    onSave,
    type = "text",
    className,
    display,
    multiline = false,
    onStart,
    note,
}: InlineTextProps) {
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
        onStart?.();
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
                        multiline && "whitespace-pre-wrap",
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

    const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
        // A key an input method takes for its candidates belongs to it.
        if (event.nativeEvent.isComposing) {
            return;
        }

        if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey)) {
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
    };

    return (
        <div className="min-w-0">
            {multiline ? (
                <textarea
                    // The field appears because the person asked for it, so it takes the focus.
                    autoFocus
                    rows={3}
                    value={draft}
                    aria-label={label}
                    disabled={saving}
                    className="w-full resize-y rounded-md border border-input bg-background px-2 py-1 text-[0.8125rem] outline-none focus:ring-1 focus:ring-ring"
                    onChange={(event) => setDraft(event.target.value)}
                    onBlur={() => void save()}
                    onKeyDown={onKeyDown}
                />
            ) : (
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
                    onKeyDown={onKeyDown}
                />
            )}
            {note}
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
            <ItemLink
                itemRef={itemRef}
                onOpen={onOpenItem}
                className="work-row-title text-start hover:underline"
                data-peek-ref={itemRef}
            >
                <span className="work-ref me-2">{itemRef}</span>
                {/* A pause between the ref and the title for a screen reader; the eye reads the gap. */}
                <span className="sr-only">, </span>
                {title ?? (read.isError ? "Not readable" : "")}
            </ItemLink>
            {trailing}
        </div>
    );
}
