/**
 * The words a state move needs before it runs: the proof of a finish, the reason of a drop or a reopen. The store
 * refuses an empty one, so the verb waits until something is typed; a refusal of the store shows under the field
 * in its own words.
 */
import { checklistOf } from "@app/work/ui/features/comments/checklist";
import { useItem } from "@app/work/ui/lib/hooks";
import { Input } from "@ui/arc/input/input";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { type FormEvent, useEffect, useState } from "react";
import type { TextVerb } from "./board-model";

export interface VerbAsk {
    verb: TextVerb;
    ref: string;
    title: string;
}

interface VerbCopy {
    heading: string;
    description: string;
    label: string;
    confirm: string;
    pending: string;
    destructive: boolean;
}

const COPY: Record<TextVerb, VerbCopy> = {
    finish: {
        heading: "Finish",
        description: "The store keeps the proof with the item.",
        label: "Proof: the command, where it ran, the commit",
        confirm: "Finish item",
        pending: "Finishing…",
        destructive: false,
    },
    drop: {
        heading: "Drop",
        description: "Nobody will do it. Its worker reads the reason.",
        label: "Why nobody will do it",
        confirm: "Drop item",
        pending: "Dropping…",
        destructive: true,
    },
    reopen: {
        heading: "Reopen",
        description: "Its worker is told, with the reason.",
        label: "What is still wrong, with the evidence",
        confirm: "Reopen item",
        pending: "Reopening…",
        destructive: false,
    },
};

export interface VerbDialogProps {
    ask: VerbAsk | null;
    busy: boolean;
    /** The store's refusal of the last try, in its own words. */
    error: string | null;
    onCancel: () => void;
    /** `commits` is empty for every verb but a finish that names some. */
    onSubmit: (text: string, commits: string[]) => void;
}

/** A heading names the item by its title, cut so it stays one line. */
const TITLE_CHARS = 60;

/** Commit ids as a person types them: with commas or spaces between them. */
function typedCommits(typed: string): string[] {
    return typed.split(/[\s,]+/).filter((sha) => sha.length > 0);
}

export function VerbDialog({ ask, busy, error, onCancel, onSubmit }: VerbDialogProps) {
    const [text, setText] = useState("");
    const [commits, setCommits] = useState("");
    const askRef = ask?.ref;
    // A finish names the acceptance lines nobody ticked, so the proof can answer them or the item stays open.
    const shown = useItem(ask?.verb === "finish" ? ask.ref : undefined);
    const acceptance = checklistOf(shown.data?.item.acceptance);
    const unticked = acceptance.items.filter((line) => !line.done);

    // A new ask starts empty; the words of the last one never carry over to another item.
    useEffect(() => {
        if (askRef !== undefined) {
            setText("");
            setCommits("");
        }
    }, [askRef]);

    if (ask === null) {
        return null;
    }

    const copy = COPY[ask.verb];
    const ready = text.trim().length > 0 && !busy;
    const submit = (event: FormEvent): void => {
        event.preventDefault();

        if (ready) {
            onSubmit(text.trim(), ask.verb === "finish" ? typedCommits(commits) : []);
        }
    };

    return (
        <Modal
            open
            onOpenChange={(open) => {
                if (!open && !busy) {
                    onCancel();
                }
            }}
            title={`${copy.heading} ${ask.title.length > TITLE_CHARS ? `${ask.title.slice(0, TITLE_CHARS - 1)}…` : ask.title}`}
            description={copy.description}
        >
            <form
                onSubmit={submit}
                className="flex min-h-0 flex-col"
                // The footer's hint holds in every field of the dialog, not only in the first one.
                onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        submit(event);
                    }
                }}
            >
                <ModalBody>
                    <p className="m-0 text-xs text-muted-foreground">
                        <span className="work-ref">{ask.ref}</span>
                    </p>
                    {ask.verb === "finish" && unticked.length > 0 && (
                        <div className="rounded-md border border-border p-2 text-xs" data-unticked={unticked.length}>
                            <p className="m-0 mb-1 font-medium">
                                {unticked.length} of {acceptance.total} acceptance lines are not ticked
                            </p>
                            <ul className="m-0 list-none space-y-0.5 p-0 text-muted-foreground">
                                {unticked.map((line) => (
                                    <li key={line.line}>☐ {line.text}</li>
                                ))}
                            </ul>
                        </div>
                    )}
                    <Textarea
                        label={copy.label}
                        value={text}
                        rows={3}
                        autoFocus
                        disabled={busy}
                        error={error ?? undefined}
                        onChange={(event) => setText(event.target.value)}
                    />
                    {ask.verb === "finish" && (
                        <Input
                            label="Commits, when there are some"
                            value={commits}
                            placeholder="for example abc1234, def5678"
                            disabled={busy}
                            onChange={(event) => setCommits(event.target.value)}
                        />
                    )}
                </ModalBody>
                <ModalFooter hint="Cmd or Ctrl and Enter">
                    <Button variant="quiet" onClick={onCancel} disabled={busy}>
                        Cancel
                    </Button>
                    <Button type="submit" variant={copy.destructive ? "danger" : "primary"} disabled={!ready}>
                        {busy ? copy.pending : copy.confirm}
                    </Button>
                </ModalFooter>
            </form>
        </Modal>
    );
}
