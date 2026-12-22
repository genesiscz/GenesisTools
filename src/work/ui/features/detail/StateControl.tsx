/** The state of an item and the verbs its state allows. A refused verb shows the store's words. */
import { failureWords, InlineError, retryOf } from "@app/work/ui/components/Failure";
import { BlockedBadge } from "@app/work/ui/components/pickers";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { VerbDialog } from "@app/work/ui/features/board/VerbDialog";
import { type StateVerb, useStateVerb, workKeys, workQuery } from "@app/work/ui/lib/hooks";
import { blockedSentence } from "@app/work/ui/lib/outline";
import { verbLabel } from "@app/work/ui/lib/verbs";
import { stateFace } from "@app/work/ui/lib/vocab";
import type { OutlineResult } from "@genesiscz/utils/work/tree";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@ui/vitrinka/atoms/button";
import { Ban } from "lucide-react";
import { type ReactNode, useCallback, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { allowedVerbs, newestBlockedBy } from "./model";

/**
 * The verbs that ask the person for words: the proof of a finish, the reason of a drop or a reopen, and the optional
 * note of a confirm (what was checked).
 */
type TextVerb = "finish" | "drop" | "reopen" | "confirm";

function asksWords(verb: StateVerb): verb is TextVerb {
    return verb === "finish" || verb === "drop" || verb === "reopen" || verb === "confirm";
}

function verbParams(verb: StateVerb, ref: string, said: string, commits: string[]) {
    switch (verb) {
        case "accept":
            return { refs: [ref] };
        case "confirm":
            return said.length > 0 ? { refs: [ref], note: said } : { refs: [ref] };
        case "drop":
            return { refs: [ref], why: said };
        case "finish":
            return commits.length > 0 ? { ref, proof: said, commits } : { ref, proof: said };
        case "reopen":
            return { ref, why: said };
        case "claim":
        case "release":
            return { ref };
    }
}

/** The open blockers of the item as an outline this tab already holds says them (the grid's, the board's, the timeline's). */
function loadedBlockedBy(client: QueryClient, ref: string): number | undefined {
    // Only an outline a view shows now: one that nothing watches is not read again and can be long out of date.
    const shown = client.getQueryCache().findAll({ queryKey: workKeys.of("outline"), type: "active" });
    return newestBlockedBy(
        shown.map((query) => ({
            data: client.getQueryData<OutlineResult>(query.queryKey),
            updatedAt: query.state.dataUpdatedAt,
            stale: query.state.isInvalidated,
        })),
        ref
    );
}

/**
 * The count from a loaded outline, kept current as that outline refreshes. An item opened from a list then needs no read
 * of its own for it, so the open is one read (show) and one draw instead of a second read and its draws (w_jx04jrby).
 */
function useLoadedBlockedBy(ref: string): number | undefined {
    const client = useQueryClient();
    const read = () => loadedBlockedBy(client, ref);
    // One subscription for the life of the control: a new function per render made React subscribe again each time.
    const subscribe = useCallback((listener: () => void) => client.getQueryCache().subscribe(listener), [client]);
    return useSyncExternalStore(subscribe, read, read);
}

export function StateControl({
    itemRef,
    title,
    state,
    project,
    outside = 0,
}: {
    itemRef: string;
    title: string;
    state: string;
    project: string;
    /** Its outside blockers (MRs, PRs, ADO work items), counted from its own fields (w_v164gb6b). */
    outside?: number;
}) {
    const verbs = allowedVerbs(state);
    // The open blockers come from the item's own outline node, so the count is the one the grid and the board show.
    // An outline on screen already holds that node; only an item opened on its own (its page, a link) reads its own.
    const loaded = useLoadedBlockedBy(itemRef);
    const own = useQuery({
        ...workQuery("outline", { project, root: itemRef, depth: 1, closed: true }, { project }),
        select: (data) => data.nodes.find((node) => node.ref === itemRef)?.blockedBy ?? 0,
        enabled: loaded === undefined,
    });
    const blockedBy = loaded ?? own.data ?? 0;
    // A verb's warning and its failure go to a row of their own under the controls, so no button grows or moves (X-05).
    const [notes, setNotes] = useState<HTMLDivElement | null>(null);

    return (
        <div className="flex flex-col gap-1" data-field="state">
            <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1 text-[0.8125rem]">
                    <StateGlyph state={state} />
                    {stateFace(state).label}
                </span>
                <BlockedBadge blockedBy={blockedBy} outside={outside} itemRef={itemRef} />
                {verbs.length === 0 ? (
                    // Every state the store has today leaves by a verb: a state this page does not know comes from a newer
                    // store, and a reload brings the page that knows it.
                    <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                        This page does not know how to change this state yet.
                        <Button size="sm" variant="ghost" onClick={() => window.location.reload()}>
                            Reload the page
                        </Button>
                    </span>
                ) : (
                    verbs.map((verb) => (
                        <VerbButton
                            key={verb}
                            verb={verb}
                            state={state}
                            itemRef={itemRef}
                            title={title}
                            project={project}
                            blockedBy={blockedBy}
                            outside={outside}
                            notes={notes}
                        />
                    ))
                )}
            </div>
            <div ref={setNotes} className="flex flex-col gap-0.5 empty:hidden" data-state-notes="" />
        </div>
    );
}

/** The words of a failed verb for its dialog: "Not saved:" and the store's words, or what an unreachable server lost. */
function messageOf(error: unknown): string | null {
    return error === null || error === undefined ? null : failureWords(error);
}

function VerbButton({
    verb,
    state,
    itemRef,
    title,
    project,
    blockedBy,
    outside,
    notes,
}: {
    verb: StateVerb;
    state: string;
    itemRef: string;
    title: string;
    project: string;
    blockedBy: number;
    outside: number;
    /** The row under the controls where this verb's warning and failure show. */
    notes: HTMLElement | null;
}) {
    const write = useStateVerb(verb, project);
    const [open, setOpen] = useState(false);
    // Claim of a blocked item asks once more in place: the first click says what blocks it (W2-4).
    const [warned, setWarned] = useState(false);
    const guarded = verb === "claim" && blockedBy + outside > 0;

    const run = async (said: string, commits: string[]): Promise<void> => {
        try {
            await write.mutateAsync({ params: verbParams(verb, itemRef, said, commits) });
            setOpen(false);
        } catch (error) {
            // The mutation keeps the error; the control shows its words.
            console.debug("[work detail] the store refused", verb, error);
        }
    };

    if (!asksWords(verb)) {
        const said: ReactNode = (
            <>
                {guarded && warned && (
                    <span className="work-tone-danger text-xs" role="status" data-e2e="work-claim-blocked">
                        {`${blockedSentence(blockedBy, outside)}. Claim it anyway?`}
                    </span>
                )}
                {/* Nothing was typed for this verb, so the line promises no kept words. */}
                <InlineError error={write.error} onRetry={retryOf(write)} typed={false} className="mt-0" />
            </>
        );

        return (
            <>
                <Button
                    size="sm"
                    variant="secondary"
                    reason={write.isPending ? "Saving…" : undefined}
                    onClick={() => {
                        if (guarded && !warned) {
                            setWarned(true);
                            return;
                        }

                        void run("", []);
                    }}
                >
                    {guarded && warned ? "Claim anyway" : verbLabel(verb, state)}
                </Button>
                {notes !== null && createPortal(said, notes)}
            </>
        );
    }

    return (
        <>
            <Button
                size="sm"
                variant={verb === "drop" ? "ghost" : "secondary"}
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => {
                    write.reset();
                    setOpen(true);
                }}
            >
                {/* The one quiet verb carries an icon, like every other quiet action of the panel. */}
                {verb === "drop" && <Ban className="size-3.5" aria-hidden="true" />}
                {verbLabel(verb, state)}
            </Button>
            {/* The same dialog the board asks with: a heading that names the item, Cancel, and Cmd Enter in every field. */}
            <VerbDialog
                ask={open ? { verb, ref: itemRef, title } : null}
                busy={write.isPending}
                error={messageOf(write.error)}
                onCancel={() => setOpen(false)}
                onSubmit={(said, commits) => void run(said, commits)}
            />
        </>
    );
}
