import { KeptLine } from "@app/work/ui/components/DraftLine";
import { refusalWords } from "@app/work/ui/components/Failure";
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { DateField, ItemPicker, PersonPicker } from "@app/work/ui/components/pickers";
import { VERB_MISSING, verbConfirm, verbEffect, verbHeading, verbKept } from "@app/work/ui/components/verb-words";
import {
    BULK_VERB_DETAIL,
    BULK_VERB_LABEL,
    type BulkCall,
    type BulkVerb,
    batchDone,
    bulkApplies,
    callsByProject,
    type FieldEdit,
    mergeChoice,
    partialWords,
    planEdits,
    STATE_BULK_VERBS,
    type StateBulkVerb,
    stateInverse,
    useBulkHandler,
} from "@app/work/ui/features/filters/bulk";
import { StateMenu } from "@app/work/ui/features/filters/StateMenu";
import { WorkerMenu } from "@app/work/ui/features/filters/WorkerMenu";
import { openPower } from "@app/work/ui/features/power/open";
import { WorkCallError } from "@app/work/ui/lib/api";
import { clearDraft, draftScope, formField, useKeptField, useKeptText, verbField } from "@app/work/ui/lib/drafts";
import {
    restoreEdit,
    useFacets,
    useStateVerb,
    useWorkWrite,
    workKeys,
    writeWorkLoose,
    writtenValues,
} from "@app/work/ui/lib/hooks";
import { selection, useSelection } from "@app/work/ui/lib/selection";
import { retag, type TagMode, tagsOfRefs, typedTags } from "@app/work/ui/lib/tags";
import { pushUndo, type UndoResult } from "@app/work/ui/lib/undo";
import { severityFace, type Tone, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { formatCount } from "@genesiscz/utils/format";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@genesiscz/utils/ui/components/dialog";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@genesiscz/utils/ui/components/dropdown-menu";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_TYPES, LINK_KINDS, type LinkKind, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode, OutlineResult } from "@genesiscz/utils/work/tree";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Button } from "@ui/arc/button/button";
import { Input } from "@ui/arc/input/input";
import { BulkBar } from "@ui/vitrinka/collection/bulk-bar";
import { kitButtonClass } from "@ui/vitrinka/core/control-variants";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";

interface BulkNote {
    about: ReadonlySet<string>;
    text: string;
    tone: Extract<Tone, "muted" | "danger">;
}

/** A verb that asks a question before it runs. */
type Asking = Exclude<BulkVerb, "accept" | "claim" | "confirm">;

interface BulkWork {
    refs: string[];
    /** Keeps the notes the store sent with a write it took. */
    keep: (reply: { diagnostics: readonly { message: string }[] }) => void;
    /** A note of the bar itself: what ran and what was left out. */
    say: (text: string) => void;
}

const TAG_SUGGESTIONS = 12;
/** A bulk action that runs longer than this shows what it is doing. */
const PROGRESS_AFTER_MS = 300;

/** The field verbs, in the order of the "Set" menu. */
const SET_VERBS = ["severity", "type", "due", "shift", "estimate", "for", "move"] as const;

/** The nodes of every cached outline. */
export function cachedOutline(client: QueryClient): OutlineNode[] {
    return client
        .getQueriesData<OutlineResult>({ queryKey: workKeys.of("outline") })
        .flatMap(([, data]) => data?.nodes ?? []);
}

/** The selected items as the cached outlines hold them, by ref. A ref no outline holds is left out. */
export function nodesFromCache(client: QueryClient, refs: Iterable<string>): Map<string, OutlineNode> {
    const wanted = new Set(refs);
    const found = new Map<string, OutlineNode>();

    for (const node of cachedOutline(client)) {
        if (wanted.has(node.ref) && !found.has(node.ref)) {
            found.set(node.ref, node);
        }
    }

    return found;
}

/** "Severity high", "Due Dec 20", the change in words, for the result note and the undo note. */
function editWords(edit: FieldEdit): string {
    switch (edit.field) {
        case "severity":
            return edit.value === null
                ? "Severity cleared"
                : `Severity ${severityFace(edit.value)?.label ?? edit.value}`;
        case "type":
            return `Type ${typeFace(edit.value).label}`;
        case "due":
            return edit.value === null ? "Due day cleared" : `Due ${edit.value}`;
        case "estimate":
            return edit.value === null ? "Estimate cleared" : `Estimate ${edit.value} h`;
        case "for":
            return edit.value === "" ? "Owner cleared" : `For ${edit.value}`;
        case "parent":
            return edit.value === null ? "Taken out of its parent" : `Moved under ${edit.value}`;
        default:
            return `Dates shifted by ${edit.days} ${Math.abs(edit.days) === 1 ? "day" : "days"}`;
    }
}

/**
 * What the selection can do, at the foot of the workspace while rows are selected: the state verbs (each acts on the
 * items it applies to and says how many it left out), tag, and a "Set" menu for every field the store edits. A field
 * edit is one undo entry for the whole selection.
 */
export function BulkActions({ project }: { project: string }) {
    const client = useQueryClient();
    const selected = useSelection();
    const accept = useStateVerb("accept", project);
    const confirm = useStateVerb("confirm", project);
    const drop = useStateVerb("drop", project);
    const batch = useWorkWrite("batch");
    const [running, setRunning] = useState<BulkVerb | undefined>();
    // A bulk action that takes longer than a moment says what it is doing.
    const [progress, setProgress] = useState<string | undefined>();
    // A note belongs to the selection it was about: a new selection hides it.
    const [note, setNote] = useState<BulkNote | undefined>();
    const [asking, setAsking] = useState<Asking | undefined>();
    // The state and worker menus of the whole selection, with the refs it held when the menu opened.
    const [menu, setMenu] = useState<{ kind: "state" | "worker"; refs: string[] } | undefined>();
    const shownNote = note !== undefined && note.about === selected ? note : undefined;
    // The selected items as the grid shows them, to know what each verb can act on.
    const nodes = useMemo(() => [...nodesFromCache(client, selected).values()], [client, selected]);
    const applies = (verb: BulkVerb): OutlineNode[] => nodes.filter((node) => bulkApplies(verb, node));
    // The items a verb that asks for words acts on: its dialog names the one by its title (Y-10).
    const acting = asking === undefined ? [] : applies(asking);
    // Words typed for one selected item are that item's draft; for several, the bulk bar's draft of this project.
    const wordsRef = draftScope([...selected], `bulk:${project}`);

    /** Runs one bulk action; true when the store refused none of it. */
    const attempt = async (verb: BulkVerb, work: (bulk: BulkWork) => Promise<void>): Promise<boolean> => {
        const refs = [...selection.get()];

        if (refs.length === 0) {
            return false;
        }

        const notes: string[] = [];
        const says: string[] = [];
        const slow = setTimeout(
            () => setProgress(`${BULK_VERB_LABEL[verb]}: ${formatCount(refs.length, "item")}…`),
            PROGRESS_AFTER_MS
        );

        setRunning(verb);
        setNote(undefined);

        try {
            await work({
                refs,
                keep: (reply) => {
                    notes.push(...reply.diagnostics.map((diagnostic) => diagnostic.message));
                },
                say: (text) => {
                    says.push(text);
                },
            });

            // A write the store took with a note keeps the selection, so the note stays readable beside the items it
            // is about. A plain success clears the selection and says what ran in the undo note.
            if (notes.length === 0 && says.length === 0) {
                selection.clear();
            } else {
                setNote({ about: selection.get(), text: [...says, ...notes].join(" "), tone: "muted" });
            }

            return true;
        } catch (error) {
            console.debug(`[work] the store refused a bulk ${verb}`, error);
            setNote({ about: selection.get(), text: [...says, refusalWords(error)].join(" "), tone: "danger" });
            return false;
        } finally {
            clearTimeout(slow);
            setProgress(undefined);
            setRunning(undefined);
        }
    };

    /**
     * Every write of one bulk action in one batch call per project (w_j51xxmq8): one request id, one refresh of the
     * queries after it. A write per item made each item wait for the refresh the one before had started. Answers the
     * calls the store took, and the refusal that stopped the rest.
     */
    const runBatch = async (
        calls: readonly BulkCall[],
        { keep, say }: Pick<BulkWork, "keep" | "say">
    ): Promise<{ done: BulkCall[]; replied: Map<BulkCall, unknown>; error?: unknown }> => {
        const done: BulkCall[] = [];
        /** What the store answered for a call: its item as the write left it. */
        const replied = new Map<BulkCall, unknown>();

        for (const [where, group] of callsByProject(calls)) {
            try {
                const reply = await batch.mutateAsync({
                    params: { calls: group.map(({ method, params }) => ({ method, params })) },
                    call: { project: where },
                    undo: false,
                });
                keep({ diagnostics: [...reply.diagnostics, ...reply.data.flatMap((one) => one.diagnostics)] });
                done.push(...group);

                for (const [index, call] of group.entries()) {
                    const one = reply.data[index];
                    replied.set(call, one?.ok ? one.data : undefined);
                }
            } catch (error) {
                done.push(...group.slice(0, error instanceof WorkCallError ? batchDone(error.diagnostics) : 0));

                if (calls.length > 1) {
                    say(partialWords(calls, done.length));
                }

                return { done, replied, error };
            }
        }

        return { done, replied };
    };

    /**
     * One undo for a whole bulk action (W2-34, M1-7): the inverse writes, and the redo, each as one batch. `inverse`
     * and `done` are index by index; a field edit goes only where the item still holds what the other direction left.
     */
    const undoBatch = (
        label: string,
        inverse: readonly BulkCall[],
        done: readonly BulkCall[],
        replied: ReadonlyMap<BulkCall, unknown>
    ): void => {
        if (inverse.length === 0) {
            return;
        }

        const written = done.map((call) =>
            call.method === "edit" ? writtenValues(replied.get(call), call.params) : call.params
        );

        const send = async (
            calls: readonly BulkCall[],
            left: readonly Record<string, unknown>[]
        ): Promise<UndoResult> => {
            const kept: string[] = [];
            const held: BulkCall[] = [];

            for (const [index, one] of calls.entries()) {
                if (one.method !== "edit") {
                    held.push(one);
                    continue;
                }

                const { ref, ...restore } = one.params;
                // One write each, not one batch: a refused item keeps its values and the others still go back.
                const back = await restoreEdit(client, {
                    ref: String(ref),
                    written: left[index] ?? {},
                    restore,
                    call: { project: one.project },
                });
                kept.push(...(back?.kept ?? []));
            }

            for (const [where, group] of callsByProject(held)) {
                const sent = group.map(({ method, params }) => ({ method, params }));
                await writeWorkLoose(client, "batch", { calls: sent }, { project: where });
            }

            return { kept };
        };

        pushUndo({
            label,
            undo: () => send(inverse, written),
            redo: () =>
                send(
                    done,
                    inverse.map((call) => call.params)
                ),
        });
    };

    const runState = (verb: StateBulkVerb, words = ""): Promise<boolean> =>
        attempt(verb, async ({ refs, keep, say }) => {
            const known = nodesFromCache(client, refs);
            // An item the grid does not hold is sent anyway: the store judges it.
            const fit = refs.filter((ref) => {
                const node = known.get(ref);
                return node === undefined || bulkApplies(verb, node);
            });
            const left = refs.length - fit.length;

            if (fit.length === 0) {
                say(
                    `None of the selected items can be ${BULK_VERB_LABEL[verb].toLowerCase()}ed: ${BULK_VERB_DETAIL[verb]}`
                );
                return;
            }

            if (verb === "accept") {
                keep(await accept.mutateAsync({ params: { refs: fit } }));
            } else if (verb === "confirm") {
                keep(await confirm.mutateAsync({ params: { refs: fit } }));
            } else if (verb === "drop") {
                keep(await drop.mutateAsync({ params: { refs: fit, why: words } }));
            } else {
                // The store takes these one item per call, so they go as one batch; the first refusal stops the rest.
                const calls: BulkCall[] = fit.map((ref) => ({
                    project: known.get(ref)?.project ?? project,
                    method: verb,
                    params:
                        verb === "claim" ? { ref } : verb === "finish" ? { ref, proof: words } : { ref, why: words },
                }));
                const { done, replied, error } = await runBatch(calls, { keep, say });
                const inverse = done.flatMap((call) => {
                    const back = stateInverse(verb, String(call.params.ref));
                    return back === undefined ? [] : [{ project: call.project, ...back }];
                });

                undoBatch(`${BULK_VERB_LABEL[verb]}: ${formatCount(done.length, "item")}`, inverse, done, replied);

                if (error !== undefined) {
                    throw error;
                }
            }

            if (left > 0) {
                say(
                    `${BULK_VERB_LABEL[verb]}: ${formatCount(fit.length, "item")} done, ${formatCount(left, "item")} left as ${left === 1 ? "it was" : "they were"}.`
                );
            }
        });

    const runEdit = (verb: BulkVerb, change: FieldEdit): Promise<boolean> =>
        attempt(verb, async ({ refs, keep, say }) => {
            const known = nodesFromCache(client, refs);
            const steps = planEdits(change, [...known.values()]);
            const words = editWords(change);

            if (steps.length === 0) {
                say(`${words}: every selected item has it already.`);
                return;
            }

            const calls: BulkCall[] = steps.map((step) => ({
                project: step.project,
                method: "edit",
                params: step.params,
            }));
            const { done, replied, error } = await runBatch(calls, { keep, say });
            // Each item gets its own old value back.
            const inverse = done.map((call) => ({ ...call, params: steps[calls.indexOf(call)]?.inverse ?? {} }));

            undoBatch(`${words} on ${formatCount(done.length, "item")}`, inverse, done, replied);

            if (error !== undefined) {
                throw error;
            }

            const same = refs.length - steps.length;

            if (same > 0) {
                say(
                    `${words} on ${formatCount(done.length, "item")}; ${formatCount(same, "item")} had it already or could not take it.`
                );
            }
        });

    const tag = (tags: string[], mode: TagMode): Promise<boolean> =>
        attempt("tag", async ({ refs, keep, say }) => {
            const now = await tagsOfRefs(refs, project);
            const known = nodesFromCache(client, refs);
            const calls: BulkCall[] = [];
            const inverse: BulkCall[] = [];

            // The store takes the whole tag list of one item per edit; they go as one batch.
            for (const ref of refs) {
                const before = now.get(ref) ?? [];
                const next = retag(before, tags, mode);

                if (next !== undefined) {
                    const where = known.get(ref)?.project ?? project;
                    calls.push({ project: where, method: "edit", params: { ref, tags: next } });
                    inverse.push({ project: where, method: "edit", params: { ref, tags: before } });
                }
            }

            if (calls.length === 0) {
                say(mode === "add" ? "Every selected item has that tag already." : "No selected item has that tag.");
                return;
            }

            const { done, replied, error } = await runBatch(calls, { keep, say });
            const back = done.flatMap((call) => inverse[calls.indexOf(call)] ?? []);

            undoBatch(`Tags on ${formatCount(done.length, "item")}`, back, done, replied);

            if (error !== undefined) {
                throw error;
            }
        });

    /** Every selected item gets one link to the same item (M3-13); the undo takes each link away again. */
    const runLink = (kind: LinkKind, to: string): Promise<boolean> =>
        attempt("link", async ({ refs, keep, say }) => {
            const known = nodesFromCache(client, refs);
            const from = refs.filter((ref) => ref !== to);
            const calls: BulkCall[] = from.map((ref) => ({
                project: known.get(ref)?.project ?? project,
                method: "link",
                params: { ref, kind, to },
            }));

            if (calls.length === 0) {
                say("An item cannot link to itself.");
                return;
            }

            const { done, replied, error } = await runBatch(calls, { keep, say });
            const inverse = done.map((call) => ({ ...call, method: "unlink" }));

            undoBatch(`Link ${LINK_WORDS[kind]} ${to}: ${formatCount(done.length, "item")}`, inverse, done, replied);

            if (error !== undefined) {
                throw error;
            }
        });

    const ask = (verb: BulkVerb): void => {
        if (verb === "accept" || verb === "claim" || verb === "confirm") {
            void runState(verb);
            return;
        }

        setAsking(verb);
    };

    useBulkHandler(ask);

    const stateButton = (verb: StateBulkVerb): ReactNode => {
        const fit = applies(verb).length;
        const all = nodes.length;
        // Only the items the grid does not hold are unknown; a verb none of the known ones takes is off (W2-33).
        const off = all > 0 && fit === 0 && all === selected.size;
        const count = fit > 0 && fit < selected.size ? ` ${fit}` : "";
        const why = off
            ? `${BULK_VERB_DETAIL[verb]} None of the selected items is in a state it starts from.`
            : fit < selected.size && fit > 0
              ? `${BULK_VERB_DETAIL[verb]} It acts on ${formatCount(fit, "item")} of the ${selected.size}; the rest stay as they are.`
              : BULK_VERB_DETAIL[verb];

        return (
            <button
                key={verb}
                type="button"
                data-verb={verb}
                className={kitButtonClass({ variant: "ghost", size: "sm" })}
                disabled={running !== undefined || off}
                title={why}
                aria-label={`${BULK_VERB_LABEL[verb]}${count}. ${why}`}
                onClick={() => ask(verb)}
            >
                {running === verb ? `${BULK_VERB_LABEL[verb]}…` : `${BULK_VERB_LABEL[verb]}${count}`}
            </button>
        );
    };

    return (
        <>
            <BulkBar
                count={selected.size}
                onClear={() => selection.clear()}
                aria-label="Selected items"
                data-e2e="work-bulk-bar"
                verbs={
                    shownNote !== undefined ? (
                        <span
                            role="alert"
                            className={cn("line-clamp-2 max-w-96 text-xs", toneClass(shownNote.tone))}
                            title={shownNote.text}
                        >
                            {shownNote.text}
                        </span>
                    ) : progress !== undefined ? (
                        <span role="status" className="text-xs text-muted-foreground" data-e2e="work-bulk-progress">
                            {progress}
                        </span>
                    ) : undefined
                }
            >
                {(["state", "worker"] as const).map((kind) => (
                    <button
                        key={kind}
                        type="button"
                        data-verb={`menu-${kind}`}
                        className={kitButtonClass({ variant: "ghost", size: "sm" })}
                        disabled={running !== undefined}
                        title={
                            kind === "state"
                                ? "Change the state of every selected item"
                                : "Choose the worker of every selected item"
                        }
                        onClick={() => setMenu({ kind, refs: [...selection.get()] })}
                    >
                        {kind === "state" ? "State…" : "Worker…"}
                    </button>
                ))}
                {STATE_BULK_VERBS.map((verb) => stateButton(verb))}
                <button
                    type="button"
                    data-verb="tag"
                    className={kitButtonClass({ variant: "ghost", size: "sm" })}
                    disabled={running !== undefined}
                    title={BULK_VERB_DETAIL.tag}
                    onClick={() => ask("tag")}
                >
                    {running === "tag" ? "Tag…" : "Tag"}
                </button>
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <button
                            type="button"
                            data-verb="set"
                            className={kitButtonClass({ variant: "ghost", size: "sm" })}
                            disabled={running !== undefined}
                            title="Change one field on every selected item"
                        >
                            Set
                            <ChevronDown className="size-3" />
                        </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" side="top">
                        {SET_VERBS.map((verb) => (
                            <DropdownMenuItem key={verb} title={BULK_VERB_DETAIL[verb]} onSelect={() => ask(verb)}>
                                {BULK_VERB_LABEL[verb]}…
                            </DropdownMenuItem>
                        ))}
                        <DropdownMenuItem title={BULK_VERB_DETAIL.link} onSelect={() => ask("link")}>
                            {BULK_VERB_LABEL.link}…
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <button
                            type="button"
                            data-verb="handoff"
                            className={kitButtonClass({ variant: "ghost", size: "sm" })}
                            disabled={running !== undefined}
                            title="Give the selected items to an agent as one handoff (M3-12)"
                        >
                            Hand off
                            <ChevronDown className="size-3" />
                        </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" side="top">
                        <DropdownMenuItem
                            title="A new handoff whose tasks are the selected items"
                            onSelect={() => openPower({ kind: "handoff", refs: [...selection.get()], mode: "new" })}
                        >
                            New handoff…
                        </DropdownMenuItem>
                        <DropdownMenuItem
                            title="The selected items join an open handoff as its tasks"
                            onSelect={() => openPower({ kind: "handoff", refs: [...selection.get()], mode: "add" })}
                        >
                            Add to an open handoff…
                        </DropdownMenuItem>
                        <DropdownMenuItem
                            title="Keep one of the selected items; the others point to it as duplicates and are dropped"
                            disabled={mergeChoice(selected, cachedOutline(client)).length < 2}
                            onSelect={() => openPower({ kind: "merge", refs: [...selection.get()] })}
                        >
                            Mark as duplicates…
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            </BulkBar>
            <WordsDialog
                verb={asking === "drop" || asking === "finish" || asking === "reopen" ? asking : undefined}
                count={acting.length || selected.size}
                title={(acting.length === 1 ? acting[0] : acting.length === 0 ? nodes[0] : undefined)?.title}
                draftRef={wordsRef}
                onClose={() => setAsking(undefined)}
                onRun={(verb, words) => {
                    setAsking(undefined);
                    // The words stay kept until the store took the move: a refusal leaves them for the next try.
                    void runState(verb, words).then((done) => {
                        if (done) {
                            clearDraft(wordsRef, verbField(verb));
                        }
                    });
                }}
            />
            {menu?.kind === "state" && <StateMenu refs={menu.refs} onDone={() => setMenu(undefined)} />}
            {menu?.kind === "worker" && <WorkerMenu refs={menu.refs} onDone={() => setMenu(undefined)} />}
            <TagDialog
                open={asking === "tag"}
                count={selected.size}
                project={project}
                draftRef={wordsRef}
                onOpenChange={(open) => setAsking(open ? "tag" : undefined)}
                onTag={(tags, mode) => {
                    setAsking(undefined);
                    return tag(tags, mode);
                }}
            />
            <LinkDialog
                open={asking === "link"}
                count={selected.size}
                project={project}
                exclude={[...selected]}
                onClose={() => setAsking(undefined)}
                onRun={(kind, to) => {
                    setAsking(undefined);
                    void runLink(kind, to);
                }}
            />
            <SetDialog
                verb={
                    asking !== undefined && (SET_VERBS as readonly string[]).includes(asking)
                        ? (asking as (typeof SET_VERBS)[number])
                        : undefined
                }
                nodes={nodes}
                count={selected.size}
                project={project}
                onClose={() => setAsking(undefined)}
                onRun={(verb, change) => {
                    setAsking(undefined);
                    void runEdit(verb, change);
                }}
            />
        </>
    );
}

const WORDS: Record<"drop" | "finish" | "reopen", { title: string; label: string; placeholder: string }> = {
    drop: {
        title: "Drop",
        label: "Why",
        placeholder: "Done another way",
    },
    finish: {
        title: "Finish",
        label: "Proof: the command, where it ran, the commit",
        placeholder: "bun run test on the Mac, commit 1a2b3c",
    },
    reopen: {
        title: "Reopen",
        label: "What is still wrong",
        placeholder: "The fix does not cover the narrow screen",
    },
};

type WordsVerb = "drop" | "finish" | "reopen";

/**
 * A verb that needs words: a drop asks why, a finish asks for the proof, a reopen asks what is still wrong. The words
 * are kept as a draft (`draftRef`): Escape, a click outside and a reload keep them, Cancel throws them away.
 */
function WordsDialog({
    verb,
    count,
    title,
    draftRef,
    onClose,
    onRun,
}: {
    verb: WordsVerb | undefined;
    count: number;
    /** The one item's title, when the verb acts on one. */
    title: string | undefined;
    draftRef: string;
    onClose: () => void;
    onRun: (verb: WordsVerb, words: string) => void;
}) {
    return (
        <Dialog open={verb !== undefined} onOpenChange={(open) => !open && onClose()}>
            <DialogContent
                className="sm:max-w-md"
                // Escape closes this question only; without the mark the bulk bar would read it and clear the selection.
                onEscapeKeyDown={(event) => {
                    event.preventDefault();
                    onClose();
                }}
            >
                {verb !== undefined && (
                    <WordsForm
                        key={`${draftRef}:${verb}`}
                        verb={verb}
                        count={count}
                        title={title}
                        draftRef={draftRef}
                        onClose={onClose}
                        onRun={onRun}
                    />
                )}
            </DialogContent>
        </Dialog>
    );
}

function WordsForm({
    verb,
    count,
    title,
    draftRef,
    onClose,
    onRun,
}: {
    verb: WordsVerb;
    count: number;
    title: string | undefined;
    draftRef: string;
    onClose: () => void;
    onRun: (verb: WordsVerb, words: string) => void;
}) {
    const kept = useKeptField(draftRef, verbField(verb));
    const text = kept.text.trim();
    const face = WORDS[verb];

    return (
        <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
                event.preventDefault();

                if (text.length > 0) {
                    onRun(verb, text);
                }
            }}
        >
            <DialogHeader>
                <DialogTitle>{verbHeading(face.title, count, title)}</DialogTitle>
                <DialogDescription>{verbEffect(verb, count)}</DialogDescription>
            </DialogHeader>
            <KeptLine field={kept} words={verbKept(verb)} e2e="work-bulk-draft" />
            <Input
                label={face.label}
                value={kept.text}
                onChange={(event) => kept.set(event.target.value)}
                placeholder={face.placeholder}
                autoFocus
                description={text.length === 0 ? VERB_MISSING[verb] : undefined}
                data-e2e={`work-${verb}-words`}
            />
            <DialogFooter>
                <Button
                    type="button"
                    variant="ghost"
                    title="Close and throw the typed words away. Escape or a click outside keeps them for the next time."
                    onClick={() => {
                        kept.clear();
                        onClose();
                    }}
                >
                    Cancel
                </Button>
                <Button
                    type="submit"
                    variant={verb === "drop" ? "danger" : undefined}
                    disabled={text.length === 0}
                    title={text.length === 0 ? VERB_MISSING[verb] : undefined}
                >
                    {verbConfirm(face.title, count)}
                </Button>
            </DialogFooter>
        </form>
    );
}

/** One field for every selected item, with how many it changes before it runs (M1-7). */
function SetDialog({
    verb,
    nodes,
    count,
    project,
    onClose,
    onRun,
}: {
    verb: (typeof SET_VERBS)[number] | undefined;
    nodes: readonly OutlineNode[];
    count: number;
    project: string;
    onClose: () => void;
    onRun: (verb: BulkVerb, change: FieldEdit) => void;
}) {
    const [change, setChange] = useState<FieldEdit | undefined>();
    const [typed, setTyped] = useState("");

    useEffect(() => {
        setChange(undefined);
        setTyped("");
    }, [verb]);

    const steps = change === undefined ? [] : planEdits(change, nodes);
    const unknown = count - nodes.length;
    const had = count - steps.length - unknown;
    const preview =
        change === undefined
            ? undefined
            : `It changes ${formatCount(steps.length, "item")} of the ${count}${had > 0 ? `; ${formatCount(had, "item")} ${had === 1 ? "has" : "have"} it already` : ""}${unknown > 0 ? `; ${formatCount(unknown, "item")} ${unknown === 1 ? "is" : "are"} not on screen and ${unknown === 1 ? "is" : "are"} left out` : ""}.`;

    const body = (): ReactNode => {
        switch (verb) {
            case "severity":
                return (
                    <div className="flex flex-wrap gap-1">
                        {[...SEVERITIES, null].map((value) => (
                            <button
                                key={value ?? "none"}
                                type="button"
                                aria-pressed={change?.field === "severity" && change.value === value}
                                className={cn(
                                    kitButtonClass({ variant: "ghost", size: "sm" }),
                                    change?.field === "severity" &&
                                        change.value === value &&
                                        "bg-[var(--work-wash-strong)]"
                                )}
                                onClick={() => setChange({ field: "severity", value })}
                            >
                                {value !== null && <LabelIcon kind="severity" value={value} />}
                                {value === null ? "No severity" : (severityFace(value)?.label ?? value)}
                            </button>
                        ))}
                    </div>
                );
            case "type":
                return (
                    <div className="flex flex-wrap gap-1">
                        {ITEM_TYPES.map((value) => (
                            <button
                                key={value}
                                type="button"
                                aria-pressed={change?.field === "type" && change.value === value}
                                className={cn(
                                    kitButtonClass({ variant: "ghost", size: "sm" }),
                                    change?.field === "type" && change.value === value && "bg-[var(--work-wash-strong)]"
                                )}
                                onClick={() => setChange({ field: "type", value })}
                            >
                                <LabelIcon kind="type" value={value} />
                                {typeFace(value).label}
                            </button>
                        ))}
                    </div>
                );
            case "due":
                return (
                    <DateField
                        value={change?.field === "due" ? (change.value ?? undefined) : undefined}
                        onChange={(value) => setChange({ field: "due", value })}
                    />
                );
            case "shift":
            case "estimate":
                return (
                    <Input
                        label={verb === "shift" ? "Days (a minus moves them earlier)" : "Hours (empty clears it)"}
                        value={typed}
                        inputMode="decimal"
                        autoFocus
                        onChange={(event) => {
                            const next = event.target.value;
                            setTyped(next);
                            const number = Number(next.trim().replace(",", "."));

                            if (verb === "shift") {
                                setChange(
                                    Number.isInteger(number) && next.trim() !== ""
                                        ? { field: "shift", days: number }
                                        : undefined
                                );
                            } else {
                                setChange(
                                    next.trim() === ""
                                        ? { field: "estimate", value: null }
                                        : Number.isFinite(number) && number >= 0
                                          ? { field: "estimate", value: number }
                                          : undefined
                                );
                            }
                        }}
                    />
                );
            case "for":
                return (
                    <PersonPicker
                        project={project || undefined}
                        value={change?.field === "for" ? change.value : undefined}
                        onChange={(value) => setChange({ field: "for", value: value ?? "" })}
                    />
                );
            case "move":
                return (
                    <ItemPicker
                        project={project || undefined}
                        allProjects={project === ""}
                        exclude={nodes.map((node) => node.ref)}
                        label="The new parent"
                        onPick={(ref) => setChange({ field: "parent", value: ref })}
                    />
                );
            default:
                return null;
        }
    };

    return (
        <Dialog open={verb !== undefined} onOpenChange={(open) => !open && onClose()}>
            <DialogContent
                className="sm:max-w-md"
                onEscapeKeyDown={(event) => {
                    event.preventDefault();
                    onClose();
                }}
            >
                {verb !== undefined && (
                    <form
                        className="flex flex-col gap-4"
                        onSubmit={(event) => {
                            event.preventDefault();

                            if (change !== undefined && steps.length > 0) {
                                onRun(verb, change);
                            }
                        }}
                    >
                        <DialogHeader>
                            <DialogTitle>
                                {BULK_VERB_LABEL[verb]}: {formatCount(count, "item")}
                            </DialogTitle>
                            <DialogDescription>{BULK_VERB_DETAIL[verb]} Cmd Z takes it back.</DialogDescription>
                        </DialogHeader>
                        {body()}
                        {change?.field === "parent" && (
                            <p className="text-xs text-muted-foreground">Parent: {change.value}</p>
                        )}
                        {preview !== undefined && (
                            <p className="text-xs text-muted-foreground" aria-live="polite">
                                {preview}
                            </p>
                        )}
                        <DialogFooter>
                            <Button type="button" variant="ghost" onClick={onClose}>
                                Cancel
                            </Button>
                            <Button
                                type="submit"
                                disabled={change === undefined || steps.length === 0}
                                data-e2e="work-bulk-set"
                            >
                                {change === undefined ? "Apply" : `Apply to ${formatCount(steps.length, "item")}`}
                            </Button>
                        </DialogFooter>
                    </form>
                )}
            </DialogContent>
        </Dialog>
    );
}

/** How a link reads from the selected items: "related to", "blocks", "duplicate of". */
const LINK_WORDS: Record<LinkKind, string> = {
    related: "related to",
    "duplicate-of": "duplicate of",
    "recheck-of": "recheck of",
    "follow-up-of": "follow-up of",
    blocks: "blocks",
};

function LinkDialog({
    open,
    count,
    project,
    exclude,
    onClose,
    onRun,
}: {
    open: boolean;
    count: number;
    project: string;
    exclude: string[];
    onClose: () => void;
    onRun: (kind: LinkKind, to: string) => void;
}) {
    const [kind, setKind] = useState<LinkKind>("related");
    const [to, setTo] = useState<string>();

    useEffect(() => {
        if (open) {
            setKind("related");
            setTo(undefined);
        }
    }, [open]);

    return (
        <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
            <DialogContent className="sm:max-w-md">
                <form
                    className="flex flex-col gap-4"
                    onSubmit={(event) => {
                        event.preventDefault();

                        if (to !== undefined) {
                            onRun(kind, to);
                        }
                    }}
                >
                    <DialogHeader>
                        <DialogTitle>
                            {BULK_VERB_LABEL.link}: {formatCount(count, "item")}
                        </DialogTitle>
                        <DialogDescription>{BULK_VERB_DETAIL.link} Cmd Z takes it back.</DialogDescription>
                    </DialogHeader>
                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                        Each selected item
                        <select
                            className="h-8 rounded-md border border-border bg-background px-2 text-sm text-foreground"
                            value={kind}
                            data-e2e="work-bulk-link-kind"
                            onChange={(event) => {
                                const next = LINK_KINDS.find((value) => value === event.currentTarget.value);

                                if (next !== undefined) {
                                    setKind(next);
                                }
                            }}
                        >
                            {LINK_KINDS.map((value) => (
                                <option key={value} value={value}>
                                    {LINK_WORDS[value]}
                                </option>
                            ))}
                        </select>
                    </label>
                    <ItemPicker
                        project={project || undefined}
                        allProjects={project === ""}
                        exclude={exclude}
                        label="The item they link to"
                        onPick={(ref) => setTo(ref)}
                    />
                    {to !== undefined && (
                        <p className="text-xs text-muted-foreground">
                            Each selected item {LINK_WORDS[kind]} {to}
                        </p>
                    )}
                    <DialogFooter>
                        <Button type="button" variant="ghost" onClick={onClose}>
                            Cancel
                        </Button>
                        <Button type="submit" disabled={to === undefined} data-e2e="work-bulk-link">
                            {to === undefined ? "Link" : `Link ${formatCount(count, "item")}`}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

interface TagDialogProps {
    open: boolean;
    count: number;
    project: string;
    /** Where the typed tags wait: the one selected item, or the bulk bar of this project. */
    draftRef: string;
    onOpenChange: (open: boolean) => void;
    /** Runs the change; true when the store took it, and only then are the typed tags thrown away. */
    onTag: (tags: string[], mode: TagMode) => Promise<boolean>;
}

/** The typed tags of the bulk Tag dialog, kept like the words of a bulk state move. */
const BULK_TAGS_FIELD = formField("bulk-tags");

/** Tags to add to the selection or to take from it. The project's own tags are one click away. */
function TagDialog({ open, count, project, draftRef, onOpenChange, onTag }: TagDialogProps) {
    // Escape and a click outside keep the typed tags for the next time; Cancel throws them away, and so does a change
    // the store took.
    const [typed, setTyped, clearTyped] = useKeptText(draftRef, BULK_TAGS_FIELD);
    const facets = useFacets(project);
    const tags = typedTags(typed);
    const known = (facets.data?.tags ?? [])
        .map((entry) => entry.tag)
        .filter((name) => !tags.includes(name))
        .slice(0, TAG_SUGGESTIONS);
    const run = (mode: TagMode): void => {
        void onTag(tags, mode).then((done) => {
            if (done) {
                clearTyped();
            }
        });
    };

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
                            run("add");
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
                        <Button
                            type="button"
                            variant="ghost"
                            title="Close and throw the typed tags away. Escape or a click outside keeps them for the next time."
                            onClick={() => {
                                clearTyped();
                                onOpenChange(false);
                            }}
                        >
                            Cancel
                        </Button>
                        <Button
                            type="button"
                            variant="ghost"
                            disabled={tags.length === 0}
                            data-e2e="work-tag-remove"
                            onClick={() => run("remove")}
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
