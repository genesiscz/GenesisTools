/**
 * The words a state move needs before it runs: the proof of a finish, the reason of a drop or a reopen. The store
 * refuses an empty one, so the verb waits until something is typed; a refusal of the store shows under the field
 * in its own words. The words are a draft of the item and the verb (`lib/drafts`): Escape, a click outside, the close
 * button and a reload keep them, the grid's state menu shows the same draft, and only a move that went through or
 * Cancel throws them away.
 */
import { KeptLine } from "@app/work/ui/components/DraftLine";
import { verbKept, verbMissing } from "@app/work/ui/components/verb-words";
import { checklistOf } from "@app/work/ui/features/comments/checklist";
import { clearDraft, FINISH_COMMITS_FIELD, useKeptField, verbField } from "@app/work/ui/lib/drafts";
import { useItem } from "@app/work/ui/lib/hooks";
import { Input } from "@ui/arc/input/input";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { type FormEvent, useEffect, useRef } from "react";
import type { TextVerb } from "./board-model";

/** The verbs this dialog asks words for; a confirm's note is optional (w_fqri4tt1). */
export type DialogVerb = TextVerb | "confirm";

export interface VerbAsk {
    verb: DialogVerb;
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
    /** The verb runs with nothing typed. */
    optional?: boolean;
}

const COPY: Record<DialogVerb, VerbCopy> = {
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
    confirm: {
        heading: "Confirm",
        description: "It becomes done and keeps the agent's proof. Your note shows in its activity, with your name.",
        label: "What did you check? (optional)",
        confirm: "Confirm item",
        pending: "Confirming…",
        destructive: false,
        optional: true,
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

export function VerbDialog(props: VerbDialogProps) {
    if (props.ask === null) {
        return null;
    }

    // One form per item and verb, so each opening reads its own kept words and says so.
    return <VerbForm key={`${props.ask.ref}:${props.ask.verb}`} {...props} ask={props.ask} />;
}

function VerbForm({ ask, busy, error, onCancel, onSubmit }: VerbDialogProps & { ask: VerbAsk }) {
    const field = verbField(ask.verb);
    const text = useKeptField(ask.ref, field);
    const commits = useKeptField(ask.ref, FINISH_COMMITS_FIELD);
    // True from a submit until the store refuses it: a move that went through closes the dialog, and its words go.
    const sent = useRef(false);
    // A finish names the acceptance lines nobody ticked, so the proof can answer them or the item stays open.
    const shown = useItem(ask.verb === "finish" ? ask.ref : undefined);
    const acceptance = checklistOf(shown.data?.item.acceptance);
    const unticked = acceptance.items.filter((line) => !line.done);

    useEffect(() => {
        if (error !== null) {
            sent.current = false;
        }
    }, [error]);

    useEffect(
        () => () => {
            if (sent.current) {
                clearDraft(ask.ref, field);
                clearDraft(ask.ref, FINISH_COMMITS_FIELD);
            }
        },
        [ask.ref, field]
    );

    const copy = COPY[ask.verb];
    const typed = text.text.trim();
    const ready = (copy.optional === true || typed.length > 0) && !busy;
    const submit = (event: FormEvent): void => {
        event.preventDefault();

        if (ready) {
            sent.current = true;
            onSubmit(typed, ask.verb === "finish" ? typedCommits(commits.text) : []);
        }
    };
    const cancel = (): void => {
        text.clear();
        commits.clear();
        onCancel();
    };

    return (
        <Modal
            open
            onOpenChange={(open) => {
                // Escape, a click outside and the close button keep the words for the next time.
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
                    <KeptLine field={text} words={verbKept(ask.verb)} e2e="work-verb-draft" />
                    <Textarea
                        label={copy.label}
                        value={text.text}
                        rows={3}
                        autoFocus
                        disabled={busy}
                        error={error ?? undefined}
                        // The button stays off until the field holds words; this line says so (W-16).
                        description={typed.length === 0 && error === null ? verbMissing(ask.verb) : undefined}
                        onChange={(event) => text.set(event.target.value)}
                    />
                    {ask.verb === "finish" && (
                        <Input
                            label="Commits, when there are some"
                            value={commits.text}
                            placeholder="for example abc1234, def5678"
                            disabled={busy}
                            onChange={(event) => commits.set(event.target.value)}
                        />
                    )}
                </ModalBody>
                <ModalFooter hint="Cmd or Ctrl and Enter">
                    <Button
                        variant="quiet"
                        onClick={cancel}
                        disabled={busy}
                        title="Close and throw the typed words away. Escape or a click outside keeps them for the next time."
                    >
                        Cancel
                    </Button>
                    <Button
                        type="submit"
                        variant={copy.destructive ? "danger" : "primary"}
                        disabled={!ready}
                        title={typed.length === 0 ? verbMissing(ask.verb) : undefined}
                    >
                        {busy ? copy.pending : copy.confirm}
                    </Button>
                </ModalFooter>
            </form>
        </Modal>
    );
}
