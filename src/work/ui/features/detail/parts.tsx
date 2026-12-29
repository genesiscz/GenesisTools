/** Small parts the sections of the item detail share: a row of the properties, an inline editor, a date. */

import { InlineError } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { formatDate } from "@app/work/ui/lib/dates";
import { useItem } from "@app/work/ui/lib/hooks";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@ui/vitrinka/atoms/button";
import { Input } from "@ui/vitrinka/atoms/input";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { ChevronDown, Pencil, Plus } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useRef, useState } from "react";
import { middleSplit } from "./model";

/** One row of the properties: the label, then the value or its control, on one 20px line so every row is as tall. */
export function PropRow({ label, field, children }: { label: string; field: string; children: ReactNode }) {
    return (
        <div className="contents" data-field={field}>
            <dt className="py-1 text-[0.8125rem] leading-5 text-muted-foreground [overflow-wrap:anywhere]">{label}</dt>
            <dd className="min-w-0 py-1 text-[0.8125rem] leading-5 break-words">{children}</dd>
        </div>
    );
}

/**
 * The grid of label and value pairs: one pair a row, two pairs a row once the surrounding `@container` is 40rem wide (a
 * wide side panel or one column of a page). Pairs never cross a group, so the pairing is always by meaning. The labels
 * are short and fixed, so their column is narrow (6rem holds "In production"; a longer field name wraps) and the value
 * takes the rest of the row in every host.
 */
export const PROP_GRID =
    "m-0 grid grid-cols-[6rem_minmax(0,1fr)] items-baseline gap-x-3 @min-[40rem]:grid-cols-[6rem_minmax(0,1fr)_6rem_minmax(0,1fr)] @min-[40rem]:gap-x-5";

/**
 * A value that a press changes, in a cell: the cell's whole width, the hover wash, and its affordance (a chevron for a
 * picker, a pencil for a field) at the end, shown on hover, keyboard focus and an open picker, and always on a finger.
 */
export const VALUE_CELL =
    "group -mx-1 flex w-[calc(100%+0.5rem)] min-w-0 items-center gap-2 rounded px-1 text-start leading-5 hover:bg-[var(--work-wash)] focus-visible:outline-2";
export const AFFORDANCE =
    "size-3 flex-none text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 group-aria-expanded:opacity-100 motion-reduce:transition-none pointer-coarse:opacity-100";
/** The kit's quiet picker in a cell: the cell's text size and line, so it is as tall as every other value. */
export const COMBO_CELL =
    "-mx-1 h-auto w-[calc(100%+0.5rem)] rounded px-1 leading-5 [font:inherit] hover:bg-[var(--work-wash)]";

/** The face of an empty property in the page's rail: "+ name", in one line with the others. */
export const CHIP =
    "inline-flex w-auto items-center gap-1 rounded-md border border-dashed border-[var(--work-hairline)] px-1.5 py-0.5 text-xs leading-5 text-muted-foreground hover:bg-[var(--work-wash)] hover:text-foreground focus-visible:outline-2";

export function ChipWords({ name }: { name: string }) {
    return (
        <span className="inline-flex items-center gap-1">
            <Plus className="size-3 flex-none" aria-hidden="true" />
            {name}
        </span>
    );
}

/** A small labelled group of properties that belong together (the item, its people, its plan, its dates). */
export function PropGroup({
    title,
    group,
    quiet = false,
    children,
}: {
    title: string;
    group: string;
    /** Facts a person reads last (when it was made and changed): the values in the quiet ink. */
    quiet?: boolean;
    children: ReactNode;
}) {
    const id = useId();

    return (
        <section className="min-w-0" aria-labelledby={id} data-group={group}>
            <h3 id={id} className="m-0 mb-0.5 text-xs font-medium text-foreground">
                {title}
            </h3>
            <dl className={cn(PROP_GRID, quiet && "[&_dd]:text-muted-foreground")}>{children}</dl>
        </section>
    );
}

/**
 * The look of rendered markdown in the panel: lists keep their markers, a code block sits in its own box with its own
 * scroll, and a long word, address or path wraps (each wrapped line of inline code keeps its own box). The headings of
 * the text stay at the text's own size, so every section heading of the panel stands above them and a heading inside
 * the text never reads as a field or a part of the item. They keep two levels: a "#" and a "##" heading in the body
 * ink and semibold (a "#" heading also opens a part of the text with a hairline and more room above), the deeper ones
 * medium in the quiet ink; the two strong levels keep a 2 rem line, the room they had as h1 and h2. The selectors name the
 * tags after {@link MARKDOWN_HEADING_OFFSET}: "#" renders as an h3.
 */
export const MARKDOWN_CLASS = [
    "min-w-0 max-w-full text-[0.8125rem] leading-[1.6] [overflow-wrap:anywhere] [&>:first-child]:mt-0",
    "[&_p]:my-0 [&_p+p]:mt-2 [&_ul]:my-1 [&_ol]:my-1 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-0.5",
    "[&_h3]:mt-6 [&_h3]:mb-1 [&_h3]:border-t [&_h3]:border-[var(--work-hairline)] [&_h3]:pt-3 [&_h3]:text-[0.8125rem] [&_h3]:leading-8 [&_h3]:font-semibold [&_h3]:text-foreground [&>h3:first-child]:border-t-0 [&>h3:first-child]:pt-0 [&_h3+h4]:mt-2",
    "[&_h4]:mt-4 [&_h4]:mb-0.5 [&_h4]:text-[0.8125rem] [&_h4]:leading-8 [&_h4]:font-semibold [&_h4]:text-foreground",
    "[&_:is(h5,h6)]:mt-3 [&_:is(h5,h6)]:mb-0.5 [&_:is(h5,h6)]:text-[0.8125rem] [&_:is(h5,h6)]:font-medium [&_:is(h5,h6)]:text-muted-foreground",
    "[&_pre]:my-2 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:border-[var(--work-hairline)] [&_pre]:bg-[var(--work-wash)] [&_pre]:p-2 [&_pre]:[overflow-wrap:normal]",
    "[&_pre_code]:whitespace-pre [&_code]:font-mono [&_code]:text-[0.75rem] [&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-[var(--work-wash-strong)] [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-px [&_:not(pre)>code]:[box-decoration-break:clone] [&_:not(pre)>code]:[-webkit-box-decoration-break:clone]",
    "[&_a]:underline [&_a]:break-all [&_img]:max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto",
].join(" ");

/**
 * How far rendered markdown moves its headings down: the page title is the h1 and each part of the panel an h2, so a
 * "#" heading of the text is an h3 below them. Every markdown that wears {@link MARKDOWN_CLASS} passes it.
 */
export const MARKDOWN_HEADING_OFFSET = 2;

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

/**
 * A value that opens a picker in a popover: the value reads like text in its cell, the picker sits under it. With
 * `icon`, the trigger is a section's action instead: a quiet button with that icon and `shown` as its words.
 */
export function PickerField({
    label,
    shown,
    children,
    width = "w-72",
    icon,
    chip,
}: {
    label: string;
    shown: ReactNode;
    children: (close: () => void) => ReactNode;
    width?: string;
    icon?: ReactNode;
    /** An empty property in the page's rail: the trigger is a "+ name" chip with these words. */
    chip?: string;
}) {
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                {chip !== undefined ? (
                    <button type="button" className={CHIP} aria-label={`${label}, add it`} aria-expanded={open}>
                        <ChipWords name={chip} />
                    </button>
                ) : icon !== undefined ? (
                    <Button size="sm" variant="ghost" aria-expanded={open}>
                        {icon}
                        {shown}
                    </Button>
                ) : (
                    <button
                        type="button"
                        className={VALUE_CELL}
                        aria-label={`${label}, change it`}
                        aria-expanded={open}
                    >
                        <span className="min-w-0 flex-1">{shown}</span>
                        <ChevronDown className={AFFORDANCE} aria-hidden="true" />
                    </button>
                )}
            </PopoverTrigger>
            <PopoverContent className={`flex ${width} flex-col gap-2 p-2`} aria-label={label}>
                {open && children(() => setOpen(false))}
            </PopoverContent>
        </Popover>
    );
}

/** A time in the person's own zone, in the dashboard's one date format; the stored value is its title. */
/** The exact moment in the reader's own time zone, for a tooltip: "Tuesday 15 December 2026 at 19:14". */
export function exactTime(ts: string): string {
    const date = new Date(ts);
    return Number.isNaN(date.getTime()) ? ts : date.toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short" });
}

export function When({ ts }: { ts: string }) {
    return (
        <time className="work-ref" dateTime={ts} title={exactTime(ts)}>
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
    /** An empty property in the page's rail: a "+ name" chip with these words until it is edited. */
    chip?: string;
    /** A value in a property cell: the cell's whole width, with a pencil on hover and keyboard focus. */
    cell?: boolean;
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
    cell = false,
    chip,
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

    if (!editing && chip !== undefined && value.length === 0) {
        return (
            <>
                <button type="button" className={CHIP} aria-label={`${label}, add it`} onClick={start}>
                    <ChipWords name={chip} />
                </button>
                <InlineError error={error} />
            </>
        );
    }

    if (!editing) {
        return (
            <>
                <button
                    type="button"
                    className={cn(
                        cell
                            ? VALUE_CELL
                            : "-mx-1 max-w-full rounded px-1 text-start hover:bg-[var(--work-wash)] focus-visible:outline-2",
                        multiline && "whitespace-pre-wrap",
                        className
                    )}
                    aria-label={`${label}: ${value || placeholder}. Press to edit`}
                    onClick={start}
                >
                    {cell ? (
                        <>
                            <span className="min-w-0 flex-1">
                                {value.length > 0 ? (
                                    (display ?? value)
                                ) : (
                                    <span className="text-muted-foreground">{placeholder}</span>
                                )}
                            </span>
                            <Pencil className={AFFORDANCE} aria-hidden="true" />
                        </>
                    ) : value.length > 0 ? (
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
            <InlineError error={error} onRetry={saving ? undefined : () => void save()} />
        </div>
    );
}

/** A reference to another item: its state, its ref and its title, which open it. */
export function ItemLine({
    itemRef,
    onOpenItem,
    trailing,
    known,
    current = false,
}: {
    itemRef: string;
    onOpenItem: (ref: string) => void;
    trailing?: ReactNode;
    /** The row when the caller already has it; else the line reads the item. */
    known?: { state: string; title: string };
    /** The row of the item the view shows (marked, for the eye and a screen reader). */
    current?: boolean;
}) {
    const read = useItem(known === undefined ? itemRef : undefined);
    const state = known?.state ?? read.data?.item.state;
    const title = known?.title ?? read.data?.item.title;

    const name = title ?? (read.isError ? "Not readable" : undefined);

    return (
        <div className="work-row gap-2 px-0" data-ref={itemRef} aria-current={current ? "true" : undefined}>
            {state !== undefined ? <StateGlyph state={state} /> : <span className="work-glyph" />}
            {/* One clipped line: the title keeps the room, and the ref, which does not fit beside it, wraps onto the
                hidden second line whole (Y-06). The title is cut only when it alone is wider than the row; the whole
                title and the ref are in the tooltip, and the row's peek (hover or Space) copies the ref. */}
            <span className="inline-flex h-[1lh] min-w-0 flex-1 flex-wrap items-baseline gap-x-2 overflow-clip">
                <ItemLink
                    itemRef={itemRef}
                    onOpen={onOpenItem}
                    className="min-w-0 max-w-full truncate text-start hover:underline"
                    title={name === undefined ? itemRef : `${name}\n${itemRef}`}
                    data-peek-ref={itemRef}
                >
                    {/* The name first (principle 14); the ref stands in for it only while the title loads. */}
                    {name ?? <span className="work-ref">{itemRef}</span>}
                </ItemLink>
                {name !== undefined && <span className="work-ref flex-none">{itemRef}</span>}
            </span>
            {trailing}
        </div>
    );
}
