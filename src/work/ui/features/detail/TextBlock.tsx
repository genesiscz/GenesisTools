/**
 * The text or the acceptance of an item: rendered markdown, edited in place. The rich editor opens only when it can
 * give back the same markdown it was given; any other text opens as plain markdown, so a save never rewrites what
 * the editor cannot hold (a table, an image, a deeper heading).
 *
 * The words being written live in the tab's session storage until they are saved or thrown away, so opening another
 * item or a reload loses nothing. A save names the revision the edit started from; when someone changed the item
 * since, the store refuses and the panel shows both versions.
 */

import { DraftLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { AttachStatus, useAttachFiles } from "@app/work/ui/features/comments/attach-files";
import { carriesFile, filesOf, pastedFiles, takeFiles } from "@app/work/ui/features/comments/attachment-model";
import { ChecklistText } from "@app/work/ui/features/comments/ChecklistText";
import { openPower } from "@app/work/ui/features/power/open";
import { clearDraft, type Draft, differs, keepDraft, readDraft } from "@app/work/ui/lib/drafts";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { htmlToMarkdown, markdownToHtml, RichTextEditor } from "@ui/arc/rich-text-editor/rich-text-editor";
import { Button } from "@ui/vitrinka/atoms/button";
import { Section } from "@ui/vitrinka/layout/section";
import { Pencil } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ConflictNote, type RevConflict, revConflictOf } from "./conflict";
import { revealText, useEditAnswer, withEditor } from "./edit-place";
import { Hint, MARKDOWN_CLASS } from "./parts";

/** A text longer than this folds after a few screens, so the sections below it stay in reach. */
const FOLD_CHARS = 2400;

/** The kept line of the text and the acceptance, in the words of every kept field ("Not sent yet: your proof from"). */
const KEPT_WORDS = "Not saved yet: your edit from";

function richHolds(markdown: string): boolean {
    if (markdown.trim().length === 0) {
        return true;
    }

    try {
        return htmlToMarkdown(markdownToHtml(markdown)).trim() === markdown.trim();
    } catch (error) {
        console.debug("[work detail] the rich editor cannot read this text, plain markdown opens", error);
        return false;
    }
}

type Mode = "view" | "rich" | "plain";

export function TextBlock({
    itemRef,
    rev,
    label,
    count,
    field,
    value,
    empty,
    onOpenItem,
    onSave,
}: {
    itemRef: string;
    /** The item's revision now. */
    rev: number;
    /** The section's heading; the Edit button sits on its right. */
    label: string;
    /** The checklist count after the heading ("2/3"). */
    count?: string;
    field: "body" | "acceptance";
    value: string | undefined;
    empty: string;
    onOpenItem: (ref: string) => void;
    /** Saves the text; `ifRev` is the revision the edit started from. */
    onSave: (next: string | null, ifRev: number) => Promise<unknown>;
}) {
    const [mode, setMode] = useState<Mode>("view");
    // True when the text itself sent the editor to plain markdown, not the person.
    const [forced, setForced] = useState(false);
    const [plain, setPlain] = useState("");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<unknown>(null);
    const [conflict, setConflict] = useState<RevConflict | null>(null);
    const [draft, setDraft] = useState<Draft | undefined>(() => readDraft(itemRef, field));
    // The draft the open editor started from: its words are in the field, so its line has Discard and no Restore (Y-09).
    const [restored, setRestored] = useState<Draft | undefined>(undefined);
    const [unfolded, setUnfolded] = useState(false);
    // A right click on selected words offers children from them (M1-18): where the menu sits and the words.
    const [menu, setMenu] = useState<{ x: number; y: number; selection: string } | null>(null);
    const shown = useRef<HTMLDivElement>(null);
    const action = useRef<HTMLButtonElement>(null);
    // The block in either mode: an attachment's pen opens the editor here with its link in view.
    const block = useRef<HTMLDivElement>(null);
    const rich = useRef(value ?? "");

    useEffect(() => {
        if (menu === null) {
            return;
        }

        // The menu appears because the person asked for it, so its one action takes the focus; without a scroll,
        // which would close it.
        action.current?.focus({ preventScroll: true });
        const shut = (event: Event): void => {
            if (!(event instanceof KeyboardEvent) || event.key === "Escape") {
                setMenu(null);
            }
        };
        window.addEventListener("keydown", shut);
        window.addEventListener("scroll", shut, true);
        return () => {
            window.removeEventListener("keydown", shut);
            window.removeEventListener("scroll", shut, true);
        };
    }, [menu]);
    const base = useRef(rev);
    const text = value ?? "";
    // A draft is words that differ from the saved text (V-13); one equal to it, left by an older build, is not shown.
    const waiting = draft !== undefined && differs(draft.text, text) ? draft : undefined;

    const keep = (next: string): void => {
        keepDraft(itemRef, field, next, text, base.current);
    };

    const open = (from?: Draft): void => {
        const start = from?.text ?? text;
        setAttached([]);
        setRestored(from);
        base.current = from?.rev ?? rev;
        setError(null);
        setConflict(null);
        rich.current = start;
        setPlain(start);
        const holds = richHolds(start);
        setForced(!holds);
        setMode(holds ? "rich" : "plain");
    };

    const close = (): void => {
        clearDraft(itemRef, field);
        setDraft(undefined);
        setRestored(undefined);
        setConflict(null);
        setError(null);
        setMode("view");
    };

    // Plain markdown is saved as typed: leading spaces can make a first line a code block.
    const current = (): string => (mode === "rich" ? rich.current.trim() : plain);

    /** Escape leaves the editor (V-13): changed words wait as the draft with Restore, unchanged ones leave none. */
    const leave = (): void => {
        keep(current());
        setDraft(readDraft(itemRef, field));
        setRestored(undefined);
        setConflict(null);
        setError(null);
        setMode("view");
    };

    useEditAnswer((ask) => {
        if (ask.place.kind !== field) {
            return false;
        }

        // A draft that waits opens with the editor, so the pen never opens the saved text over unsaved words.
        if (mode === "view") {
            open(waiting);
        }

        revealText(() => withEditor(block.current), ask.target);
        return true;
    });

    const attach = useAttachFiles(itemRef);
    const [attached, setAttached] = useState<string[]>([]);

    const attachFiles = async (files: File[]): Promise<void> => {
        const sent = await attach.upload(files);
        setAttached(sent.map((file) => file.name));
    };

    const discardTitle = `Throw the draft away; the ${label.toLowerCase()} stays as it is`;
    const inFlight = useRef(false);

    const save = async (ifRev = base.current): Promise<void> => {
        // Both the button and the keys come here; one write at a time.
        if (inFlight.current) {
            return;
        }

        inFlight.current = true;
        const next = current();
        const changed = mode === "rich" ? next !== text.trim() : next !== text;
        setSaving(true);
        setError(null);

        try {
            if (changed || ifRev !== base.current) {
                await onSave(next.trim().length > 0 ? next : null, ifRev);
            }

            close();
        } catch (failure) {
            const refused = revConflictOf(failure);
            setConflict(refused);
            setError(refused === null ? failure : null);
        } finally {
            inFlight.current = false;
            setSaving(false);
        }
    };

    if (mode === "view") {
        const long = text.length > FOLD_CHARS;
        const folded = long && !unfolded;
        return (
            <Section
                title={label}
                count={count}
                action={
                    text.length > 0 ? (
                        <Button
                            size="sm"
                            variant="ghost"
                            // A draft that waits opens with the editor, as every kept field puts its words back.
                            onClick={() => open(waiting)}
                            aria-label={`Edit the ${label.toLowerCase()}`}
                        >
                            <Pencil className="size-3.5" aria-hidden="true" />
                            Edit
                        </Button>
                    ) : undefined
                }
            >
                <div className="flex min-w-0 flex-col gap-1" data-field={field} ref={block}>
                    {waiting !== undefined && (
                        <DraftLine
                            words={KEPT_WORDS}
                            ts={waiting.ts}
                            onRestore={() => open(waiting)}
                            onDiscard={close}
                            discardTitle={discardTitle}
                            e2e="work-text-draft"
                        />
                    )}
                    {text.length > 0 ? (
                        <div
                            ref={shown}
                            className={cn("work-doc", folded && "relative max-h-[28rem] overflow-hidden")}
                            onContextMenu={(event) => {
                                const picked = window.getSelection();
                                const words = picked?.toString().trim() ?? "";
                                const inside =
                                    picked !== null &&
                                    picked.anchorNode !== null &&
                                    shown.current?.contains(picked.anchorNode) === true;

                                if (words.length > 0 && inside) {
                                    event.preventDefault();
                                    setMenu({ x: event.clientX, y: event.clientY, selection: words });
                                }
                            }}
                        >
                            <ChecklistText
                                md={text}
                                className={cn(MARKDOWN_CLASS, "max-w-[78ch]")}
                                onOpenItem={onOpenItem}
                                onSave={(next) => onSave(next, rev)}
                            />
                            {folded && (
                                <div
                                    aria-hidden="true"
                                    className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-[var(--work-doc-bg)] to-transparent"
                                />
                            )}
                        </div>
                    ) : (
                        <p className="m-0 text-[0.8125rem] text-muted-foreground">
                            {empty}{" "}
                            <button
                                type="button"
                                className="work-link"
                                onClick={() => open()}
                                aria-label={`Write the ${label.toLowerCase()}`}
                            >
                                Write it
                            </button>
                        </p>
                    )}
                    {menu !== null && (
                        <>
                            <div
                                aria-hidden="true"
                                className="fixed inset-0 z-40"
                                onPointerDown={() => setMenu(null)}
                            />
                            <div
                                role="menu"
                                aria-label="The selected words"
                                className="fixed z-50 flex min-w-56 flex-col rounded-md border border-border bg-popover p-1 text-sm text-popover-foreground shadow-md"
                                style={{ left: menu.x, top: menu.y }}
                                data-e2e="work-text-selection-menu"
                            >
                                <button
                                    type="button"
                                    role="menuitem"
                                    ref={action}
                                    className="rounded-sm px-2 py-1.5 text-left hover:bg-accent focus:bg-accent focus:outline-none"
                                    onClick={() => {
                                        openPower({
                                            kind: "split",
                                            ref: itemRef,
                                            selection: menu.selection,
                                            source: field,
                                        });
                                        setMenu(null);
                                    }}
                                >
                                    Make children from the selection…
                                </button>
                            </div>
                        </>
                    )}
                    {long && (
                        <Button
                            size="sm"
                            variant="ghost"
                            className="self-start"
                            aria-expanded={unfolded}
                            onClick={() => setUnfolded(!unfolded)}
                        >
                            {unfolded ? "Show less" : `Show all ${text.split("\n").length} lines`}
                        </Button>
                    )}
                </div>
            </Section>
        );
    }

    return (
        <Section title={label} count={count}>
            <div
                className="flex min-w-0 flex-col gap-2"
                data-field={field}
                ref={block}
                // Taken on the way down: the editor under this would drop a pasted or dropped file without a word.
                onPasteCapture={(event) => takeFiles(event, pastedFiles(event.clipboardData), attachFiles)}
                onDropCapture={(event) => takeFiles(event, filesOf(event.dataTransfer), attachFiles)}
                onDragOver={(event) => {
                    if (carriesFile(event.dataTransfer)) {
                        event.preventDefault();
                    }
                }}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        void save();
                        return;
                    }

                    // The editor's own menus take their Escape first; a plain one leaves the editor.
                    if (event.key === "Escape" && !event.defaultPrevented && !saving) {
                        event.preventDefault();
                        leave();
                    }
                }}
            >
                {restored !== undefined && (
                    <DraftLine
                        words={KEPT_WORDS}
                        ts={restored.ts}
                        onDiscard={close}
                        discardTitle={discardTitle}
                        e2e="work-text-draft"
                    />
                )}
                {mode === "rich" ? (
                    <div className="min-h-24 rounded-md border border-input bg-background px-2 py-1.5 focus-within:ring-1 focus-within:ring-ring">
                        <RichTextEditor
                            // The editor appears because the person asked to edit, so it takes the focus.
                            autoFocus
                            aria-label={label}
                            defaultMarkdown={rich.current}
                            placeholder="Write in markdown, or type / for a block"
                            onChange={(next) => {
                                rich.current = next.markdown;
                                keep(next.markdown);
                            }}
                        />
                    </div>
                ) : (
                    <div className="flex flex-col gap-1">
                        <textarea
                            aria-label={label}
                            rows={10}
                            value={plain}
                            className="w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 font-mono text-xs outline-none focus:ring-1 focus:ring-ring"
                            onChange={(event) => {
                                setPlain(event.target.value);
                                keep(event.target.value);
                            }}
                        />
                        {forced && (
                            <Hint>
                                This text holds parts the rich editor cannot keep, so it opens as plain markdown.
                            </Hint>
                        )}
                    </div>
                )}
                <div className="flex items-center gap-2">
                    <Button
                        size="sm"
                        variant="primary"
                        reason={saving ? "Saving…" : undefined}
                        onClick={() => void save()}
                        shortcut="⌘↵"
                    >
                        Save
                    </Button>
                    <Button
                        size="sm"
                        variant="ghost"
                        reason={saving ? "Saving…" : undefined}
                        title="Close the editor and throw the draft away"
                        onClick={close}
                    >
                        Cancel
                    </Button>
                    {mode === "rich" && (
                        <Button
                            size="sm"
                            variant="ghost"
                            className="ml-auto"
                            onClick={() => {
                                setPlain(rich.current);
                                setForced(false);
                                setMode("plain");
                            }}
                        >
                            Edit as markdown
                        </Button>
                    )}
                </div>
                {conflict !== null && (
                    <ConflictNote
                        conflict={conflict}
                        theirs={rev >= conflict.rev ? text : undefined}
                        mine={current()}
                        busy={saving}
                        onKeepMine={() => {
                            base.current = Math.max(conflict.rev, rev);
                            void save(base.current);
                        }}
                        onTakeTheirs={close}
                    />
                )}
                {attached.length > 0 && (
                    <Hint>
                        Attached {attached.join(", ")}. {attached.length === 1 ? "It is" : "They are"} under
                        Attachments, not in the {label.toLowerCase()}.
                    </Hint>
                )}
                <AttachStatus attach={attach} />
                <InlineError error={error} onRetry={saving ? undefined : () => void save()} />
            </div>
        </Section>
    );
}
