/**
 * The text or the acceptance of an item: rendered markdown, edited in place. The rich editor opens only when it can
 * give back the same markdown it was given; any other text opens as plain markdown, so a save never rewrites what
 * the editor cannot hold (a table, an image, a deeper heading).
 *
 * The words being written live in the tab's session storage until they are saved or thrown away, so opening another
 * item or a reload loses nothing. A save names the revision the edit started from; when someone changed the item
 * since, the store refuses and the panel shows both versions.
 */

import { ChecklistText } from "@app/work/ui/features/comments/ChecklistText";
import { formatDate } from "@app/work/ui/lib/dates";
import { htmlToMarkdown, markdownToHtml, RichTextEditor } from "@ui/arc/rich-text-editor/rich-text-editor";
import { Button } from "@ui/vitrinka/atoms/button";
import { useRef, useState } from "react";
import { ConflictNote, type RevConflict, revConflictOf } from "./conflict";
import { clearDraft, type Draft, readDraft, writeDraft } from "./drafts";
import { Hint, InlineError, MARKDOWN_CLASS } from "./parts";

/** A text longer than this folds after a few screens, so the sections below it stay in reach. */
const FOLD_CHARS = 2400;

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
    field,
    value,
    empty,
    onSave,
}: {
    itemRef: string;
    /** The item's revision now. */
    rev: number;
    label: string;
    field: "body" | "acceptance";
    value: string | undefined;
    empty: string;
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
    const [unfolded, setUnfolded] = useState(false);
    const rich = useRef(value ?? "");
    const base = useRef(rev);
    const text = value ?? "";

    const keep = (next: string): void => {
        writeDraft(itemRef, field, { text: next, rev: base.current });
    };

    const open = (from?: Draft): void => {
        const start = from?.text ?? text;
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
        setConflict(null);
        setError(null);
        setMode("view");
    };

    const current = (): string => (mode === "rich" ? rich.current : plain).trim();

    const save = async (ifRev = base.current): Promise<void> => {
        const next = current();
        setSaving(true);
        setError(null);

        try {
            if (next !== text.trim() || ifRev !== base.current) {
                await onSave(next.length > 0 ? next : null, ifRev);
            }

            close();
        } catch (failure) {
            const refused = revConflictOf(failure);
            setConflict(refused);
            setError(refused === null ? failure : null);
        } finally {
            setSaving(false);
        }
    };

    if (mode === "view") {
        const long = text.length > FOLD_CHARS;
        const folded = long && !unfolded;
        return (
            <div className="flex min-w-0 flex-col gap-1" data-field={field}>
                {draft !== undefined && (
                    <div
                        className="flex flex-wrap items-center gap-2 rounded-md border border-[var(--work-hairline)] px-2 py-1 text-xs"
                        data-e2e="work-text-draft"
                    >
                        <span className="text-muted-foreground">
                            Unsaved draft from {formatDate(draft.ts, "dayTime")}.
                        </span>
                        <Button size="sm" variant="ghost" onClick={() => open(draft)}>
                            Restore
                        </Button>
                        <Button size="sm" variant="ghost" onClick={close}>
                            Discard
                        </Button>
                    </div>
                )}
                {text.length > 0 ? (
                    <div className={folded ? "relative max-h-[28rem] overflow-hidden" : undefined}>
                        <ChecklistText md={text} className={MARKDOWN_CLASS} onSave={(next) => onSave(next, rev)} />
                        {folded && (
                            <div
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-[var(--background)] to-transparent"
                            />
                        )}
                    </div>
                ) : (
                    <Hint>{empty}</Hint>
                )}
                <div className="flex items-center gap-1">
                    <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => open()}
                        aria-label={`Edit the ${label.toLowerCase()}`}
                    >
                        Edit
                    </Button>
                    {long && (
                        <Button
                            size="sm"
                            variant="ghost"
                            aria-expanded={unfolded}
                            onClick={() => setUnfolded(!unfolded)}
                        >
                            {unfolded ? "Show less" : `Show all ${text.split("\n").length} lines`}
                        </Button>
                    )}
                </div>
            </div>
        );
    }

    return (
        <div
            className="flex min-w-0 flex-col gap-2"
            data-field={field}
            onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    void save();
                }
            }}
        >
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
                        <Hint>This text holds parts the rich editor cannot keep, so it opens as plain markdown.</Hint>
                    )}
                </div>
            )}
            <div className="flex items-center gap-2">
                <Button size="sm" variant="primary" disabled={saving} onClick={() => void save()} shortcut="⌘↵">
                    Save
                </Button>
                <Button size="sm" variant="ghost" disabled={saving} onClick={close}>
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
            <InlineError error={error} />
        </div>
    );
}
