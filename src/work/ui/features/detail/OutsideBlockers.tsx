/**
 * The MRs, PRs and ADO work items that block an item from outside (w_v164gb6b): each with its address, its note and the
 * events that clear it, and a form that records one more. The store arms a note trigger per event, so a merge or a
 * close clears the blocker by itself; Remove clears it now, with its triggers. Every write is a block or an unblock.
 */
import { InlineError, retryOf } from "@app/work/ui/components/Failure";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQuery } from "@tanstack/react-query";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Ban, Plus, X } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useDraft, useKeptText } from "./drafts";
import { DETAIL_LIST, DETAIL_ROW } from "./parts";
import { type TriggerKindView, triggerEventWords } from "./waits-model";

const FIELD_CLASS =
    "h-8 min-w-0 rounded-md border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring";
const WEB_ADDRESS = /^https?:\/\//;

export function OutsideBlockers({ data }: { data: ShowResult }) {
    const item = data.item;
    const blockers = item.fields.blockers ?? [];
    const defs = item.fields.triggers ?? [];
    const read = useQuery(workQuery("triggers", { item: item.id }));
    const kinds: TriggerKindView[] = read.data?.kinds ?? [];
    const unblock = useWorkWrite("unblock");
    const [adding, setAdding] = useState(false);
    // A blocker typed before a close or a reload opens its form again with the words.
    const targetDraft = useDraft(item.id, "blocker");
    const noteDraft = useDraft(item.id, "blocker-note");
    const waiting = targetDraft !== undefined || noteDraft !== undefined;

    return (
        <div className="flex flex-col gap-2" data-section="outside-blockers">
            {blockers.length === 0 ? null : (
                <ul className={DETAIL_LIST}>
                    {blockers.map((blocker) => {
                        const clears = blocker.triggers.flatMap((id) => {
                            const def = defs.find((one) => one.id === id);
                            return def === undefined ? [] : [triggerEventWords(def, kinds)];
                        });

                        return (
                            <li key={blocker.id} className={DETAIL_ROW} data-blocker={blocker.id}>
                                <Ban className="work-tone-danger mt-[3px] size-3.5 shrink-0" aria-hidden="true" />
                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                    {WEB_ADDRESS.test(blocker.target) ? (
                                        <a
                                            className="min-w-0 font-medium underline-offset-2 hover:underline [overflow-wrap:anywhere]"
                                            href={blocker.target}
                                            target="_blank"
                                            rel="noreferrer"
                                            title={`${blocker.target} (opens in a new tab)`}
                                        >
                                            {blocker.label}
                                        </a>
                                    ) : (
                                        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                                            {blocker.label}
                                        </span>
                                    )}
                                    {blocker.note !== undefined && blocker.note.length > 0 && (
                                        <span>{blocker.note}</span>
                                    )}
                                    <span className="text-xs text-muted-foreground" data-blocker-clears="">
                                        {clears.length > 0
                                            ? `Clears by itself when: ${clears.join("; ")}`
                                            : "Nothing outside clears it; remove it when it no longer blocks."}
                                    </span>
                                </div>
                                <IconButton
                                    size="sm"
                                    aria-label={`Remove the blocker ${blocker.label}`}
                                    icon={<X className="size-3.5" />}
                                    reason={unblock.isPending ? "Removing…" : undefined}
                                    onClick={() =>
                                        unblock.mutate({
                                            params: { ref: item.id, blocker: blocker.id },
                                            call: { project: item.project },
                                        })
                                    }
                                />
                            </li>
                        );
                    })}
                </ul>
            )}
            <InlineError error={unblock.error} onRetry={retryOf(unblock)} typed={false} />
            {adding || waiting ? (
                <BlockerAdd data={data} onDone={() => setAdding(false)} />
            ) : (
                <div className="flex flex-wrap items-center gap-2">
                    {blockers.length === 0 && (
                        <span className="text-[0.8125rem] text-muted-foreground">Nothing outside blocks it.</span>
                    )}
                    <Button
                        size="sm"
                        variant="ghost"
                        title="An MR, a PR or an ADO work item that has to merge or close first."
                        onClick={() => setAdding(true)}
                    >
                        <Plus className="size-3.5" aria-hidden="true" />
                        Add a blocker
                    </Button>
                </div>
            )}
        </div>
    );
}

function BlockerAdd({ data, onDone }: { data: ShowResult; onDone: () => void }) {
    const item = data.item;
    const block = useWorkWrite("block");
    const [target, setTarget, clearTarget] = useKeptText(item.id, "blocker");
    const [note, setNote, clearNote] = useKeptText(item.id, "blocker-note");
    const [problem, setProblem] = useState<string>();
    // Added or cancelled: the kept words go.
    const finish = (): void => {
        clearTarget();
        clearNote();
        onDone();
    };

    const submit = (submitted: FormEvent<HTMLFormElement>): void => {
        submitted.preventDefault();
        const what = target.trim();

        if (what.length === 0) {
            setProblem("Write what blocks it: an MR or PR address, owner/repo#42, or an ADO work item.");
            return;
        }

        setProblem(undefined);
        block.mutate(
            {
                params: { ref: item.id, target: what, ...(note.trim().length > 0 ? { note: note.trim() } : {}) },
                call: { project: item.project },
            },
            { onSuccess: finish }
        );
    };

    return (
        <form
            className="flex flex-col gap-2 rounded-md border border-[var(--work-hairline)] p-2"
            aria-label="Add a blocker"
            onSubmit={submit}
        >
            <input
                // The person pressed "Add a blocker" to type what blocks it.
                autoFocus
                aria-label="What blocks it"
                placeholder="An MR or PR address, owner/repo#42, or an ADO work item"
                className={FIELD_CLASS}
                value={target}
                onChange={(changed) => setTarget(changed.currentTarget.value)}
            />
            <input
                aria-label="Why it blocks this item"
                placeholder="Why it blocks this item (optional)"
                className={FIELD_CLASS}
                value={note}
                onChange={(changed) => setNote(changed.currentTarget.value)}
            />
            <div className="flex gap-2">
                <Button size="sm" variant="primary" type="submit" reason={block.isPending ? "Adding…" : undefined}>
                    Add the blocker
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    title="Close the form and throw the typed words away"
                    onClick={finish}
                >
                    Cancel
                </Button>
            </div>
            <InlineError error={problem ?? block.error} onRetry={problem === undefined ? retryOf(block) : undefined} />
        </form>
    );
}
