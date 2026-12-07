/**
 * The text or the acceptance of an item: rendered markdown, edited in place. The rich editor opens only when it can
 * give back the same markdown it was given; any other text opens as plain markdown, so a save never rewrites what
 * the editor cannot hold (a table, an image, a deeper heading).
 */

import { htmlToMarkdown, markdownToHtml, RichTextEditor } from "@ui/arc/rich-text-editor/rich-text-editor";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Markdown } from "@ui/components/markdown";
import { Button } from "@ui/vitrinka/atoms/button";
import { useRef, useState } from "react";
import { Hint, InlineError } from "./parts";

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

export function TextBlock({
    label,
    field,
    value,
    empty,
    onSave,
}: {
    label: string;
    field: "body" | "acceptance";
    value: string | undefined;
    empty: string;
    onSave: (next: string | null) => Promise<unknown>;
}) {
    const [mode, setMode] = useState<"view" | "rich" | "plain">("view");
    const [plain, setPlain] = useState("");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<unknown>(null);
    const rich = useRef(value ?? "");
    const text = value ?? "";

    const open = (): void => {
        setError(null);
        rich.current = text;
        setPlain(text);
        setMode(richHolds(text) ? "rich" : "plain");
    };

    const save = async (): Promise<void> => {
        const next = (mode === "rich" ? rich.current : plain).trim();
        setSaving(true);
        setError(null);

        try {
            if (next !== text.trim()) {
                await onSave(next.length > 0 ? next : null);
            }

            setMode("view");
        } catch (failure) {
            setError(failure);
        } finally {
            setSaving(false);
        }
    };

    if (mode === "view") {
        return (
            <div className="flex flex-col gap-1" data-field={field}>
                {text.length > 0 ? (
                    <Markdown md={text} className="work-markdown text-[0.8125rem]" />
                ) : (
                    <Hint>{empty}</Hint>
                )}
                <div>
                    <Button size="sm" variant="ghost" onClick={open} aria-label={`Edit the ${label.toLowerCase()}`}>
                        Edit
                    </Button>
                </div>
            </div>
        );
    }

    return (
        <div
            className="flex flex-col gap-2"
            data-field={field}
            onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    void save();
                }
            }}
        >
            {mode === "rich" ? (
                <RichTextEditor
                    // The editor appears because the person asked to edit, so it takes the focus.
                    autoFocus
                    aria-label={label}
                    defaultMarkdown={text}
                    placeholder="Write in markdown, or type / for a block"
                    onChange={(next) => {
                        rich.current = next.markdown;
                    }}
                />
            ) : (
                <Textarea
                    label={label}
                    description="Plain markdown: this text holds parts the rich editor cannot keep."
                    rows={10}
                    value={plain}
                    onChange={(event) => setPlain(event.target.value)}
                />
            )}
            <div className="flex items-center gap-2">
                <Button size="sm" variant="primary" disabled={saving} onClick={() => void save()} shortcut="⌘↵">
                    Save
                </Button>
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => setMode("view")}>
                    Cancel
                </Button>
                {mode === "rich" && (
                    <Button
                        size="sm"
                        variant="ghost"
                        className="ml-auto"
                        onClick={() => {
                            setPlain(rich.current);
                            setMode("plain");
                        }}
                    >
                        Edit as markdown
                    </Button>
                )}
            </div>
            <InlineError error={error} />
        </div>
    );
}
