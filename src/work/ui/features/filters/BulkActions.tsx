import { BULK_VERB_LABEL, BULK_VERBS, type BulkVerb, useBulkHandler } from "@app/work/ui/features/filters/bulk";
import { WorkCallError } from "@app/work/ui/lib/api";
import { useFacets, useStateVerb, useWorkWrite } from "@app/work/ui/lib/hooks";
import { selection, useSelection } from "@app/work/ui/lib/selection";
import { retag, type TagMode, tagsOfRefs, typedTags } from "@app/work/ui/lib/tags";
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

/** A verb that asks a question before it runs. */
type Asking = Extract<BulkVerb, "drop" | "tag">;

interface BulkWork {
    refs: string[];
    /** Keeps the notes the store sent with a write it took. */
    keep: (reply: { diagnostics: readonly { message: string }[] }) => void;
    /** A note of the bar itself, for a run that changed nothing. */
    say: (text: string) => void;
}

const TAG_SUGGESTIONS = 12;

/** The store's own words for a refused write; never text of ours. */
export function refusalText(error: unknown): string {
    if (error instanceof WorkCallError && error.diagnostics.length > 0) {
        return error.diagnostics.map((diagnostic) => diagnostic.message).join(" ");
    }

    return error instanceof Error ? error.message : String(error);
}

/**
 * What the selection can do, at the foot of the workspace while rows are selected: accept, claim, tag (which asks
 * for the tags) and drop (which asks why). A refused write keeps the selection and shows the store's diagnostics in
 * the bar.
 */
export function BulkActions({ project }: { project: string }) {
    const selected = useSelection();
    const accept = useStateVerb("accept", project);
    const claim = useStateVerb("claim", project);
    const confirm = useStateVerb("confirm", project);
    const drop = useStateVerb("drop", project);
    const edit = useWorkWrite("edit");
    const [running, setRunning] = useState<BulkVerb | undefined>();
    // A note belongs to the selection it was about: a new selection hides it.
    const [note, setNote] = useState<BulkNote | undefined>();
    const [asking, setAsking] = useState<Asking | undefined>();
    const shownNote = note !== undefined && note.about === selected ? note : undefined;

    const attempt = async (verb: BulkVerb, work: (bulk: BulkWork) => Promise<void>): Promise<void> => {
        const refs = [...selection.get()];

        if (refs.length === 0) {
            return;
        }

        const notes: string[] = [];

        setRunning(verb);
        setNote(undefined);

        try {
            await work({
                refs,
                keep: (reply) => {
                    notes.push(...reply.diagnostics.map((diagnostic) => diagnostic.message));
                },
                say: (text) => {
                    notes.push(text);
                },
            });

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

    const run = (verb: Exclude<BulkVerb, "tag">, why = ""): Promise<void> =>
        attempt(verb, async ({ refs, keep }) => {
            if (verb === "accept") {
                keep(await accept.mutateAsync({ params: { refs } }));
            } else if (verb === "confirm") {
                keep(await confirm.mutateAsync({ params: { refs } }));
            } else if (verb === "drop") {
                keep(await drop.mutateAsync({ params: { refs, why } }));
            } else {
                // The store claims one item per call; the first refusal stops the rest.
                for (const ref of refs) {
                    keep(await claim.mutateAsync({ params: { ref } }));
                }
            }
        });

    const tag = (tags: string[], mode: TagMode): Promise<void> =>
        attempt("tag", async ({ refs, keep, say }) => {
            const now = await tagsOfRefs(refs, project);
            let changed = 0;

            // The store takes the whole tag list of one item per call; the first refusal stops the rest.
            for (const ref of refs) {
                const next = retag(now.get(ref) ?? [], tags, mode);

                if (next !== undefined) {
                    keep(await edit.mutateAsync({ params: { ref, tags: next }, call: { project } }));
                    changed += 1;
                }
            }

            if (changed === 0) {
                say(mode === "add" ? "Every selected item has that tag already." : "No selected item has that tag.");
            }
        });

    const ask = (verb: BulkVerb): void => {
        if (verb === "drop" || verb === "tag") {
            setAsking(verb);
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
                open={asking === "drop"}
                count={selected.size}
                onOpenChange={(open) => setAsking(open ? "drop" : undefined)}
                onDrop={(why) => {
                    setAsking(undefined);
                    void run("drop", why);
                }}
            />
            <TagDialog
                open={asking === "tag"}
                count={selected.size}
                project={project}
                onOpenChange={(open) => setAsking(open ? "tag" : undefined)}
                onTag={(tags, mode) => {
                    setAsking(undefined);
                    void tag(tags, mode);
                }}
            />
        </>
    );
}

interface TagDialogProps {
    open: boolean;
    count: number;
    project: string;
    onOpenChange: (open: boolean) => void;
    onTag: (tags: string[], mode: TagMode) => void;
}

/** Tags to add to the selection or to take from it. The project's own tags are one click away. */
function TagDialog({ open, count, project, onOpenChange, onTag }: TagDialogProps) {
    const [typed, setTyped] = useState("");
    const facets = useFacets(project);
    const tags = typedTags(typed);
    const known = (facets.data?.tags ?? [])
        .map((entry) => entry.tag)
        .filter((name) => !tags.includes(name))
        .slice(0, TAG_SUGGESTIONS);

    useEffect(() => {
        if (open) {
            setTyped("");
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

                        if (tags.length > 0) {
                            onTag(tags, "add");
                        }
                    }}
                >
                    <DialogHeader>
                        <DialogTitle>{count === 1 ? "Tag 1 item" : `Tag ${count} items`}</DialogTitle>
                        <DialogDescription>
                            Add tags to the selected items, or remove them. A comma separates two tags.
                        </DialogDescription>
                    </DialogHeader>
                    <Input
                        label="Tags"
                        value={typed}
                        onChange={(event) => setTyped(event.target.value)}
                        placeholder="ui, release"
                        autoFocus
                        data-e2e="work-tag-input"
                    />
                    {known.length > 0 && (
                        <fieldset className="flex flex-wrap gap-1">
                            <legend className="sr-only">Tags of this project</legend>
                            {known.map((name) => (
                                <button
                                    key={name}
                                    type="button"
                                    className={kitButtonClass({ variant: "ghost", size: "sm" })}
                                    onClick={() => setTyped([...tags, name].join(", "))}
                                >
                                    {name}
                                </button>
                            ))}
                        </fieldset>
                    )}
                    <DialogFooter>
                        <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
                            Cancel
                        </Button>
                        <Button
                            type="button"
                            variant="ghost"
                            disabled={tags.length === 0}
                            data-e2e="work-tag-remove"
                            onClick={() => onTag(tags, "remove")}
                        >
                            Remove
                        </Button>
                        <Button type="submit" disabled={tags.length === 0} data-e2e="work-tag-add">
                            Add
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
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
