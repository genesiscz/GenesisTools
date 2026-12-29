/**
 * One comment in the activity (M1-23, M3-21, W3-24): its text with mentions as links, an "edited" mark, Reply, and
 * Edit and Delete on your own comments. The store keeps every earlier text in its journal; an edit can be undone.
 */

import { DraftLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { clearDraft, useDraft } from "@app/work/ui/features/detail/drafts";
import { CopyLineLink } from "@app/work/ui/features/detail/LineLink";
import { MARKDOWN_CLASS } from "@app/work/ui/features/detail/parts";
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { formatDate } from "@app/work/ui/lib/dates";
import { whileHeld, writeWork } from "@app/work/ui/lib/hooks";
import { pushUndo } from "@app/work/ui/lib/undo";
import { useQueryClient } from "@tanstack/react-query";
import { Button } from "@ui/vitrinka/atoms/button";
import { Pencil, Reply, Trash2 } from "lucide-react";
import { useState } from "react";
import { CommentComposer } from "./CommentComposer";
import { MentionMarkdown } from "./MentionMarkdown";

export interface ShownCommentLine {
    /** The comment's id, as `show` gives it. */
    id: string;
    text: string;
    edited?: string;
    deleted?: boolean;
    /** Written by the owner, so this person may edit and delete it. */
    own: boolean;
    writer: string;
}

export function CommentBody({
    comment,
    itemRef,
    project,
    people,
    editing,
    onEdit,
    onDoneEditing,
    onReply,
    onOpenItem,
    link,
    links,
}: {
    comment: ShownCommentLine;
    itemRef: string;
    project: string;
    people: readonly string[];
    editing: boolean;
    onEdit: () => void;
    onDoneEditing: () => void;
    onReply: () => void;
    onOpenItem?: (ref: string) => void;
    /** The address of this comment's line (`/item/<ref>#log-<seq>`); Copy link copies it (M3-15). */
    link?: string;
    /** The pages of the bare references the item's notes name (`show` gives them); undefined draws them as text. */
    links?: Readonly<Record<string, string>>;
}) {
    const client = useQueryClient();
    const [asking, setAsking] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<unknown>(null);
    // An edit left by Escape, a close or a reload waits here until it is saved or thrown away (W-01).
    const draftField = `comment:${comment.id}` as const;
    const editDraft = useDraft(itemRef, draftField);

    if (comment.deleted === true) {
        return (
            <p className="text-xs text-muted-foreground italic" data-comment={comment.id} data-deleted>
                This comment was deleted. The item's journal keeps its text.
            </p>
        );
    }

    const editText = (text: string) =>
        writeWork(client, "commentEdit", {
            params: { ref: itemRef, comment: comment.id, text },
            call: { project },
            undo: false,
        });

    /** The comment's text as the item holds it now; undefined for a deleted one. */
    const textNow = async (): Promise<string | undefined> => {
        const shown = unwrapWork("show", await callWork("show", { ref: itemRef }, { project }));
        const line = shown.log.find((change) => change.kind === "commented" && String(change.seq) === comment.id);
        const held = line?.payload;
        const text = typeof held === "object" && held !== null ? Reflect.get(held, "text") : undefined;
        return typeof text === "string" ? text : undefined;
    };
    /** Puts `target` back only while the comment still says what `written` left there. */
    const swapText = (written: string, target: string) => async () =>
        whileHeld({
            now: (await textNow())?.trim(),
            written: written.trim(),
            target: target.trim(),
            words: "the comment",
            run: async () => {
                await editText(target);
            },
        });

    if (editing) {
        return (
            <CommentComposer
                project={project}
                people={people}
                initial={comment.text}
                label="Edit the comment"
                submitLabel="Save"
                autoFocus
                keep={{ itemRef, field: draftField }}
                onCancel={onDoneEditing}
                onSubmit={async (text) => {
                    if (text !== comment.text.trim()) {
                        const before = comment.text;
                        await editText(text);
                        pushUndo({
                            label: "Comment edit",
                            undo: swapText(text, before),
                            redo: swapText(before, text),
                        });
                    }

                    onDoneEditing();
                }}
            />
        );
    }

    const remove = async (): Promise<void> => {
        setBusy(true);
        setError(null);

        try {
            await writeWork(client, "commentDelete", {
                params: { ref: itemRef, comment: comment.id },
                call: { project },
                undo: false,
            });
            setAsking(false);
        } catch (failure) {
            setError(failure);
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="group/comment flex flex-col gap-1" data-comment={comment.id}>
            <MentionMarkdown md={comment.text} className={MARKDOWN_CLASS} onOpenItem={onOpenItem} links={links} />
            {editDraft !== undefined && comment.own && (
                <DraftLine
                    words="Not saved yet: your edit of this comment from"
                    ts={editDraft.ts}
                    onRestore={onEdit}
                    onDiscard={() => clearDraft(itemRef, draftField)}
                    discardTitle="Throw the edit away; the comment stays as it is"
                    e2e="work-comment-edit-draft"
                />
            )}
            <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                {comment.edited !== undefined && (
                    <span title={`Edited ${formatDate(comment.edited, "dayTime")}`} data-comment-edited>
                        edited {formatDate(comment.edited, "relative")}
                    </span>
                )}
                {asking ? (
                    <span className="flex items-center gap-1" role="group" aria-label="Delete the comment?">
                        <span className="work-tone-warn">Delete this comment? The journal keeps its text.</span>
                        <Button
                            size="sm"
                            variant="secondary"
                            reason={busy ? "Deleting…" : undefined}
                            onClick={() => void remove()}
                        >
                            Delete
                        </Button>
                        <Button
                            size="sm"
                            variant="ghost"
                            reason={busy ? "Deleting…" : undefined}
                            onClick={() => setAsking(false)}
                        >
                            Keep
                        </Button>
                    </span>
                ) : (
                    <span className="flex items-center gap-1">
                        <Button size="sm" variant="ghost" onClick={onReply} aria-label={`Reply to ${comment.writer}`}>
                            <Reply className="size-3.5" aria-hidden="true" />
                            Reply
                        </Button>
                        {link !== undefined && <CopyLineLink link={link} />}
                        {comment.own && (
                            <>
                                <Button size="sm" variant="ghost" onClick={onEdit} aria-label="Edit your comment">
                                    <Pencil className="size-3.5" aria-hidden="true" />
                                    Edit
                                </Button>
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => setAsking(true)}
                                    aria-label="Delete your comment"
                                >
                                    <Trash2 className="size-3.5" aria-hidden="true" />
                                    Delete
                                </Button>
                            </>
                        )}
                    </span>
                )}
            </div>
            <InlineError error={error} onRetry={busy ? undefined : () => void remove()} typed={false} />
        </div>
    );
}
