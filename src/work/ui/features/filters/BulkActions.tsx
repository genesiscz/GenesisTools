import { BULK_VERB_LABEL, BULK_VERBS, type BulkVerb, useBulkHandler } from "@app/work/ui/features/filters/bulk";
import { WorkCallError } from "@app/work/ui/lib/api";
import { useStateVerb } from "@app/work/ui/lib/hooks";
import { selection, useSelection } from "@app/work/ui/lib/selection";
import { type Tone, toneClass } from "@app/work/ui/lib/vocab";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@genesiscz/utils/ui/components/dialog";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@ui/arc/button/button";
import { Input } from "@ui/arc/input/input";
import { BulkBar } from "@ui/vitrinka/collection/bulk-bar";
import { kitButtonClass } from "@ui/vitrinka/core/control-variants";
import { useEffect, useState } from "react";

interface BulkNote {
    about: ReadonlySet<string>;
    text: string;
    tone: Extract<Tone, "muted" | "danger">;
}

/** The store's own words for a refused write; never text of ours. */
export function refusalText(error: unknown): string {
    if (error instanceof WorkCallError && error.diagnostics.length > 0) {
        return error.diagnostics.map((diagnostic) => diagnostic.message).join(" ");
    }

    return error instanceof Error ? error.message : String(error);
}

/**
 * What the selection can do, at the foot of the workspace while rows are selected: accept, claim and drop (which
 * asks why). A refused write keeps the selection and shows the store's diagnostics in the bar.
 */
export function BulkActions({ project }: { project: string }) {
    const selected = useSelection();
    const accept = useStateVerb("accept", project);
    const claim = useStateVerb("claim", project);
    const drop = useStateVerb("drop", project);
    const [running, setRunning] = useState<BulkVerb | undefined>();
    // A note belongs to the selection it was about: a new selection hides it.
    const [note, setNote] = useState<BulkNote | undefined>();
    const [asking, setAsking] = useState(false);
    const shownNote = note !== undefined && note.about === selected ? note : undefined;

    const run = async (verb: BulkVerb, why = ""): Promise<void> => {
        const refs = [...selection.get()];

        if (refs.length === 0) {
            return;
        }

        const notes: string[] = [];
        const keep = (reply: { diagnostics: readonly { message: string }[] }): void => {
            notes.push(...reply.diagnostics.map((diagnostic) => diagnostic.message));
        };

        setRunning(verb);
        setNote(undefined);

        try {
            if (verb === "accept") {
                keep(await accept.mutateAsync({ params: { refs } }));
            } else if (verb === "drop") {
                keep(await drop.mutateAsync({ params: { refs, why } }));
            } else {
                // The store claims one item per call; the first refusal stops the rest.
                for (const ref of refs) {
                    keep(await claim.mutateAsync({ params: { ref } }));
                }
            }

            // A write the store took with a note ("w_1 is active; accept changes only a spotted item.") keeps the
            // selection, so the note stays readable beside the items it is about.
            if (notes.length === 0) {
                selection.clear();
            } else {
                setNote({ about: selection.get(), text: notes.join(" "), tone: "muted" });
            }
        } catch (error) {
            console.debug(`[work] the store refused a bulk ${verb}`, error);
            setNote({ about: selection.get(), text: refusalText(error), tone: "danger" });
        } finally {
            setRunning(undefined);
        }
    };

    const ask = (verb: BulkVerb): void => {
        if (verb === "drop") {
            setAsking(true);
            return;
        }

        void run(verb);
    };

    useBulkHandler(ask);

    return (
        <>
            <BulkBar
                count={selected.size}
                onClear={() => selection.clear()}
                aria-label="Selected items"
                data-e2e="work-bulk-bar"
                verbs={
                    shownNote === undefined ? undefined : (
                        <span role="alert" className={cn("max-w-96 text-xs", toneClass(shownNote.tone))}>
                            {shownNote.text}
                        </span>
                    )
                }
            >
                {BULK_VERBS.map((verb) => (
                    <button
                        key={verb}
                        type="button"
                        data-verb={verb}
                        className={kitButtonClass({ variant: "ghost", size: "sm" })}
                        disabled={running !== undefined}
                        onClick={() => ask(verb)}
                    >
                        {running === verb ? `${BULK_VERB_LABEL[verb]}…` : BULK_VERB_LABEL[verb]}
                    </button>
                ))}
            </BulkBar>
            <DropDialog
                open={asking}
                count={selected.size}
                onOpenChange={setAsking}
                onDrop={(why) => {
                    setAsking(false);
                    void run("drop", why);
                }}
            />
        </>
    );
}

interface DropDialogProps {
    open: boolean;
    count: number;
    onOpenChange: (open: boolean) => void;
    onDrop: (why: string) => void;
}

/** A drop needs a reason: the store keeps it in each item's log. */
function DropDialog({ open, count, onOpenChange, onDrop }: DropDialogProps) {
    const [why, setWhy] = useState("");
    const reason = why.trim();

    useEffect(() => {
        if (open) {
            setWhy("");
        }
    }, [open]);

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent
                className="sm:max-w-md"
                // Escape closes this question only; without the mark the bulk bar would read it and clear the selection.
                onEscapeKeyDown={(event) => {
                    event.preventDefault();
                    onOpenChange(false);
                }}
            >
                <form
                    className="flex flex-col gap-4"
                    onSubmit={(event) => {
                        event.preventDefault();

                        if (reason.length > 0) {
                            onDrop(reason);
                        }
                    }}
                >
                    <DialogHeader>
                        <DialogTitle>{count === 1 ? "Drop 1 item" : `Drop ${count} items`}</DialogTitle>
                        <DialogDescription>
                            Nobody will do them. The reason goes into the log of each item.
                        </DialogDescription>
                    </DialogHeader>
                    <Input
                        label="Why"
                        value={why}
                        onChange={(event) => setWhy(event.target.value)}
                        placeholder="Done another way"
                        autoFocus
                        data-e2e="work-drop-why"
                    />
                    <DialogFooter>
                        <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                            Cancel
                        </Button>
                        <Button type="submit" variant="danger" disabled={reason.length === 0}>
                            Drop
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
