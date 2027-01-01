/**
 * The comment field (M1-23, M3-21): the rich editor in a short form, Cmd Enter sends, "#" finds an item and puts its
 * ref in, "@" names a person. Up in an empty field edits your last comment. This field takes text only: a pasted
 * screenshot is refused with a note (a file goes to the item's Attachments, comments/Attachments.tsx, which copies it
 * into the store); a link or a path pastes as text.
 */

import { DraftLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { usePickerPeople, useSessions } from "@app/work/ui/components/pickers/data";
import { WorkerFaceView } from "@app/work/ui/components/WorkerName";
import { personRows, type WorkerFace } from "@app/work/ui/components/worker-face";
import {
    clearDraft,
    type Draft,
    type DraftField,
    readDraft,
    stillSent,
    writeDraft,
} from "@app/work/ui/features/detail/drafts";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useQuery } from "@tanstack/react-query";
import {
    htmlToMarkdown,
    markdownToHtml,
    RichTextEditor,
    type RichTextEditorHandle,
} from "@ui/arc/rich-text-editor/rich-text-editor";
import { Button } from "@ui/vitrinka/atoms/button";
import { cn } from "@ui/vitrinka/core/cn";
import {
    type ClipboardEvent,
    type DragEvent,
    forwardRef,
    type KeyboardEvent,
    useEffect,
    useImperativeHandle,
    useRef,
    useState,
} from "react";
import { carriesFile, NO_FILES_NOTE } from "./attachment-model";
import { type MentionQuery, mentionAt, mentionName, replyText } from "./mentions";

const SEARCH_DELAY_MS = 150;
const ITEMS_SHOWN = 8;
/** The people the @ list shows at once; typing narrows them. */
const PEOPLE_SHOWN = 10;

export interface CommentComposerHandle {
    focus(): void;
    /** Starts a reply: the comment quoted and its writer named, the caret at the end. */
    reply(text: string, writer?: string): void;
}

interface Menu extends MentionQuery {
    x: number;
    y: number;
}

interface Option {
    value: string;
    label: string;
    hint?: string;
    /** A person or a session of the @ list, drawn by its name (WorkerFaceView). */
    face?: WorkerFace;
    live?: boolean;
}

/** One row per mention word: the first row that writes a word wins. */
function uniqueOptions(options: Option[]): Option[] {
    const seen = new Set<string>();
    return options.filter((option) => {
        const key = option.value.toLowerCase();

        if (seen.has(key)) {
            return false;
        }

        seen.add(key);
        return true;
    });
}

/** The rich editor opens only for a text it gives back the same; any other text is edited as plain markdown. */
function richHolds(markdown: string): boolean {
    if (markdown.trim().length === 0) {
        return true;
    }

    try {
        return htmlToMarkdown(markdownToHtml(markdown)).trim() === markdown.trim();
    } catch (error) {
        console.debug("[work comments] the rich editor cannot read this comment, plain markdown opens", error);
        return false;
    }
}

function caretToEnd(element: HTMLElement | null): void {
    const selection = window.getSelection();

    if (element === null || selection === null) {
        return;
    }

    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
}

function listOptions(data: unknown): Option[] {
    if (!Array.isArray(data)) {
        return [];
    }

    return data.flatMap((row: unknown) => {
        if (typeof row !== "object" || row === null) {
            return [];
        }

        const ref = Reflect.get(row, "ref");
        const title = Reflect.get(row, "title");
        const project = Reflect.get(row, "project");
        return typeof ref === "string" && typeof title === "string"
            ? [
                  {
                      value: ref,
                      label: title,
                      ...(typeof project === "string" ? { hint: `${ref} · ${project}` } : { hint: ref }),
                  },
              ]
            : [];
    });
}

export interface CommentComposerProps {
    project: string;
    /** Names to offer after "@" besides the owner: the item's people. */
    people: readonly string[];
    /** The text to start from: a comment being edited. */
    initial?: string;
    label?: string;
    submitLabel?: string;
    onSubmit: (markdown: string) => Promise<unknown>;
    /** An edit shows Cancel, and Escape cancels it. */
    onCancel?: () => void;
    /** Up in an empty field. */
    onEditLast?: () => void;
    autoFocus?: boolean;
    /**
     * Keeps what is typed as a draft of the item (W-01): closing the detail, opening another item and a reload bring it
     * back, and a line says so. Sending throws it away; so does Cancel of an edit, while Escape keeps it.
     */
    keep?: { itemRef: string; field: DraftField };
}

export const CommentComposer = forwardRef<CommentComposerHandle, CommentComposerProps>(function CommentComposer(
    {
        project,
        people,
        initial,
        label = "Comment",
        submitLabel = "Comment",
        onSubmit,
        onCancel,
        onEditLast,
        autoFocus,
        keep,
    },
    ref
) {
    const editor = useRef<RichTextEditorHandle>(null);
    const wrap = useRef<HTMLDivElement>(null);
    // The draft kept from before fills the field in place of the start text, and a line says so (W-01).
    const [kept] = useState<Draft | undefined>(() =>
        keep === undefined ? undefined : readDraft(keep.itemRef, keep.field)
    );
    const [restored, setRestored] = useState(kept);
    const [first] = useState(() => kept?.text ?? initial ?? "");
    const [rich] = useState(() => richHolds(first));
    const value = useRef(first);
    const [empty, setEmpty] = useState(first.trim().length === 0);
    const [plain, setPlain] = useState(first);
    const plainNow = useRef(plain);
    plainNow.current = plain;
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<unknown>(null);
    const [note, setNote] = useState<string | null>(null);
    const [menu, setMenu] = useState<Menu | null>(null);
    const [active, setActive] = useState(0);
    const [q, setQ] = useState("");

    const itemQuery = menu?.trigger === "#" ? menu.query : null;

    useEffect(() => {
        const timer = setTimeout(() => setQ(itemQuery ?? ""), SEARCH_DELAY_MS);
        return () => clearTimeout(timer);
    }, [itemQuery]);

    const found = useQuery({
        ...workQuery("list", q === "" ? { project, limit: ITEMS_SHOWN } : { q, limit: ITEMS_SHOWN }),
        enabled: itemQuery !== null,
    });
    // "@" offers the live sessions, the people named on this item and in the project (assignees, waits, workers,
    // earlier mentions) and the roles, each by its name (W-10).
    const picker = usePickerPeople(project);
    const sessions = useSessions();
    // The read is for an older word until the pause is over; its rows must not be picked for the new one.
    const fresh = q === itemQuery;
    const options: Option[] =
        menu === null
            ? []
            : menu.trigger === "#"
              ? listOptions(fresh ? found.data : undefined)
              : uniqueOptions(
                    personRows({
                        sessions: sessions.data,
                        workers: picker.data?.workers ?? [],
                        names: [...people, ...(picker.data?.names ?? [])],
                        project,
                        needle: menu.query.toLowerCase(),
                        sessionAs: "label",
                        sessionsOnly: false,
                    }).map((row) => ({
                        value: mentionName(row.face.kind === "session" ? row.face.label : row.value),
                        label: row.face.text,
                        face: row.face,
                        live: row.group === "live",
                        ...(row.hint !== undefined ? { hint: row.hint } : {}),
                    }))
                ).slice(0, PEOPLE_SHOWN);
    const shownActive = Math.min(active, Math.max(0, options.length - 1));

    /** Keeps the typed text as the item's draft, or drops the draft once the field is back where it started. */
    const remember = (text: string): void => {
        if (keep === undefined) {
            return;
        }

        if (text.trim().length === 0 || text.trim() === (initial ?? "").trim()) {
            clearDraft(keep.itemRef, keep.field);
        } else {
            writeDraft(keep.itemRef, keep.field, { text, rev: 0 });
        }
    };

    /** Throws the kept draft away: an empty box for a new comment, the saved text for an edit. */
    const discard = (): void => {
        const back = initial ?? "";

        if (keep !== undefined) {
            clearDraft(keep.itemRef, keep.field);
        }

        setRestored(undefined);

        if (back.length === 0) {
            editor.current?.clear();
        } else {
            editor.current?.setMarkdown(back);
        }

        value.current = back;
        setPlain(back);
        setEmpty(back.trim().length === 0);
    };

    useImperativeHandle(ref, () => ({
        focus: () => editor.current?.focus(),
        reply: (text, writer) => {
            const start = replyText(text, writer);
            editor.current?.setMarkdown(start);
            value.current = start;
            remember(start);
            setEmpty(false);
            editor.current?.focus();
            caretToEnd(editor.current?.element ?? null);
        },
    }));

    /** Opens, moves or closes the mention list from where the caret stands. */
    const refresh = (): void => {
        const element = editor.current?.element;
        const selection = window.getSelection();
        const node = selection?.anchorNode;

        if (
            element == null ||
            selection == null ||
            !selection.isCollapsed ||
            node == null ||
            node.nodeType !== Node.TEXT_NODE ||
            !element.contains(node) ||
            node.parentElement?.closest("code, pre") != null
        ) {
            setMenu(null);
            return;
        }

        const query = mentionAt((node.textContent ?? "").slice(0, selection.anchorOffset));

        if (query === null || wrap.current === null || selection.rangeCount === 0) {
            setMenu(null);
            return;
        }

        const caret = selection.getRangeAt(0).getBoundingClientRect();
        const box = wrap.current.getBoundingClientRect();
        if (menu === null || menu.trigger !== query.trigger) {
            setActive(0);
        }

        setMenu({ ...query, x: Math.max(0, caret.left - box.left), y: caret.bottom - box.top + 4 });
    };

    const choose = (option: Option): void => {
        const selection = window.getSelection();
        const node = selection?.anchorNode;

        if (menu === null || selection == null || node == null || node.nodeType !== Node.TEXT_NODE) {
            return;
        }

        const offset = selection.anchorOffset;
        const range = document.createRange();
        range.setStart(node, Math.max(0, offset - menu.length));
        range.setEnd(node, offset);
        selection.removeAllRanges();
        selection.addRange(range);
        // insertText goes through the editor's own input path, so its history and its markdown follow.
        document.execCommand("insertText", false, `${menu.trigger === "@" ? "@" : ""}${option.value} `);
        setMenu(null);
    };

    const current = (): string => (rich ? value.current : plain).trim();

    const submit = async (): Promise<void> => {
        const text = current();

        if (text.length === 0 || busy) {
            return;
        }

        setBusy(true);
        setError(null);

        try {
            await onSubmit(text);
            setNote(null);
            setRestored(undefined);

            if (keep !== undefined && stillSent(keep.itemRef, keep.field, text)) {
                clearDraft(keep.itemRef, keep.field);
            }

            // Words typed (or a reply started) while the comment was on its way stay in the field.
            const unchanged = (rich ? value.current : plainNow.current).trim() === text;

            if (initial === undefined && unchanged) {
                editor.current?.clear();
                value.current = "";
                setPlain("");
                setEmpty(true);
            }
        } catch (failure) {
            setError(failure);
        } finally {
            setBusy(false);
        }
    };

    const onKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>): void => {
        // A key an input method takes for its candidates belongs to it.
        if (event.nativeEvent.isComposing) {
            return;
        }

        const mod = event.metaKey || event.ctrlKey;
        const take = (): void => {
            event.preventDefault();
            event.stopPropagation();
        };

        if (menu !== null && options.length > 0) {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                take();
                const step = event.key === "ArrowDown" ? 1 : -1;
                setActive((shownActive + step + options.length) % options.length);
                return;
            }

            if ((event.key === "Enter" && !mod) || event.key === "Tab") {
                take();
                choose(options[shownActive]);
                return;
            }
        }

        if (menu !== null && event.key === "Escape") {
            take();
            setMenu(null);
            return;
        }

        if (mod && event.key === "Enter") {
            take();
            void submit();
            return;
        }

        if (event.key === "Escape" && onCancel !== undefined) {
            take();
            onCancel();
            return;
        }

        if (event.key === "ArrowUp" && !mod && !event.shiftKey && empty && onEditLast !== undefined) {
            take();
            onEditLast();
        }
    };

    const refuseFile = (data: DataTransfer | null, event: ClipboardEvent | DragEvent): void => {
        if (carriesFile(data)) {
            event.preventDefault();
            event.stopPropagation();
            setNote(NO_FILES_NOTE);
        }
    };

    return (
        <div className="flex flex-col gap-2" data-e2e="work-comment-composer">
            {/* The keys and the paste are read on the way down, before the editor's own handlers. */}
            <div
                ref={wrap}
                className={cn(
                    "relative",
                    rich &&
                        "rounded-md border border-input px-2 py-1 focus-within:border-ring focus-within:ring-1 focus-within:ring-ring"
                )}
                onKeyDownCapture={onKeyDownCapture}
                onKeyUp={(event) => {
                    if (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End") {
                        refresh();
                    }
                }}
                onInput={() => refresh()}
                onPointerUp={() => refresh()}
                onPasteCapture={(event) => refuseFile(event.clipboardData, event)}
                onDropCapture={(event) => refuseFile(event.dataTransfer, event)}
                onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget)) {
                        setMenu(null);
                    }
                }}
            >
                {rich ? (
                    <RichTextEditor
                        ref={editor}
                        aria-label={label}
                        defaultMarkdown={first}
                        autoFocus={autoFocus}
                        placeholder="Write a comment. # finds an item, @ names a person."
                        blockHint="Type / for blocks"
                        className="min-h-[4.5rem] text-[0.8125rem]"
                        onChange={(next) => {
                            value.current = next.markdown;
                            setEmpty(next.empty);
                            remember(next.markdown);
                        }}
                    />
                ) : (
                    <textarea
                        aria-label={label}
                        rows={5}
                        value={plain}
                        autoFocus={autoFocus}
                        className="w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 font-mono text-xs outline-none focus:ring-1 focus:ring-ring"
                        onChange={(event) => {
                            setPlain(event.target.value);
                            setEmpty(event.target.value.trim().length === 0);
                            remember(event.target.value);
                        }}
                    />
                )}
                {menu !== null && (
                    <div
                        className="absolute z-30 w-72 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-md"
                        style={{ left: Math.min(menu.x, 280), top: menu.y }}
                        data-e2e="work-mention-menu"
                    >
                        {options.length === 0 ? (
                            <p className="px-2 py-1 text-xs text-muted-foreground">
                                {menu.trigger === "#"
                                    ? found.isFetching
                                        ? "Looking for items…"
                                        : "No item matches. Type words of a title or a ref."
                                    : "No person matches. Type a name; it stays plain text."}
                            </p>
                        ) : (
                            <ul
                                role="listbox"
                                aria-label={menu.trigger === "#" ? "Items to mention" : "People to mention"}
                                className="m-0 flex list-none flex-col p-0"
                            >
                                {options.map((option, index) => (
                                    <li
                                        key={option.value}
                                        role="option"
                                        aria-selected={index === shownActive}
                                        className={cn(
                                            "flex cursor-default flex-col rounded px-2 py-1 text-[0.8125rem]",
                                            index === shownActive && "bg-muted"
                                        )}
                                        onPointerMove={() => setActive(index)}
                                        onPointerDown={(event) => {
                                            // The caret stays in the editor, so the insert lands where it was typed.
                                            event.preventDefault();
                                            choose(option);
                                        }}
                                    >
                                        {option.face !== undefined ? (
                                            <WorkerFaceView face={option.face} live={option.live} />
                                        ) : (
                                            <span className="truncate">{option.label}</span>
                                        )}
                                        {option.hint !== undefined && (
                                            <span className="truncate text-[0.6875rem] text-muted-foreground">
                                                {option.hint}
                                            </span>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                )}
            </div>
            {note !== null && (
                <p className="text-xs work-tone-warn" role="status">
                    {note}
                </p>
            )}
            {restored !== undefined && (
                <DraftLine
                    words={initial === undefined ? "Not sent yet: your comment from" : "Not saved yet: your edit from"}
                    ts={restored.ts}
                    onDiscard={discard}
                    discardTitle={initial === undefined ? "Empty the comment box" : "Go back to the saved text"}
                    e2e="work-comment-draft"
                />
            )}
            <div className="flex items-center justify-end gap-2">
                {onCancel !== undefined && (
                    <Button
                        size="sm"
                        variant="ghost"
                        reason={busy ? "Saving…" : undefined}
                        title={
                            keep === undefined
                                ? undefined
                                : "Close the editor and throw the changes away. Escape closes it and keeps them."
                        }
                        onClick={() => {
                            if (keep !== undefined) {
                                clearDraft(keep.itemRef, keep.field);
                            }

                            onCancel();
                        }}
                    >
                        Cancel
                    </Button>
                )}
                <Button
                    size="sm"
                    variant="primary"
                    shortcut="⌘↵"
                    reason={
                        busy
                            ? initial === undefined
                                ? "Sending the comment…"
                                : "Saving…"
                            : empty
                              ? "Write the text first"
                              : undefined
                    }
                    onClick={() => void submit()}
                >
                    {submitLabel}
                </Button>
            </div>
            <InlineError error={error} onRetry={busy ? undefined : () => void submit()} />
        </div>
    );
});
