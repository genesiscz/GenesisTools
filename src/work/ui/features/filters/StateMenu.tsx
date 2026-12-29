/**
 * The state menu (s, D20): every state with its number and the verb that reaches it, the current one marked, and a
 * state the rules refuse grey with the store's words. The refusals and what else a verb does come from a dry run of
 * that verb, read after the first frame. A proof or a reason is asked inside the menu, or in the verb dialog when
 * Settings say so. It also holds the shell and the item chip that the worker and due menus share.
 */

import { KeptLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { useNumberPick } from "@app/work/ui/components/pickers/number-pick";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { verbEffect, verbKept, verbMissing } from "@app/work/ui/components/verb-words";
import { VerbDialog } from "@app/work/ui/features/board/VerbDialog";
import { type ItemWrite, writeEach } from "@app/work/ui/features/filters/menu-writes";
import { callWorkLoose } from "@app/work/ui/lib/api";
import { clearDraft, FINISH_COMMITS_FIELD, useKeptField, verbField } from "@app/work/ui/lib/drafts";
import { useItem, useStateVerb, workQuery, writeWorkLoose } from "@app/work/ui/lib/hooks";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { stateFace } from "@app/work/ui/lib/vocab";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@genesiscz/utils/ui/components/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@genesiscz/utils/ui/components/dialog";
import { ITEM_STATES, type ItemState } from "@genesiscz/utils/work/model/vocab";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Input } from "@ui/arc/input/input";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { Check } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

export const MENU_ITEM_CLASS = "data-[selected=true]:bg-[var(--work-wash-strong)] data-[selected=true]:text-foreground";

/** The item a menu changes: its state shape, ref and title; several items read as a count. */
export function ItemChip({ refs, title, state }: { refs: readonly string[]; title?: string; state?: string }) {
    return (
        <span className="flex min-w-0 max-w-full items-center gap-2 self-start rounded-md bg-muted/60 px-2 py-1 text-[0.8125rem]">
            {state !== undefined && <StateGlyph state={state} />}
            {refs.length === 1 ? (
                <>
                    <span className="work-ref flex-none">{refs[0]}</span>
                    <span className="min-w-0 truncate">{title ?? "Reading the item…"}</span>
                </>
            ) : (
                <span>{refs.length} items</span>
            )}
        </span>
    );
}

/**
 * After a menu closed: a menu opened by a key or from the command menu has no trigger to give the focus back to, so
 * it lands on the body. The cursor row takes it then. A focus the dialog could restore (in the detail) stays.
 */
function focusCursorRow(): void {
    // After the dialog's own restore has run.
    setTimeout(() => {
        const active = document.activeElement;

        if (active === null || active === document.body) {
            document
                .querySelector<HTMLElement>(".work-main [data-focused] [data-task-id]")
                ?.focus({ preventScroll: true });
        }
    }, 0);
}

/** The small dialog every item menu opens in. Escape and a click outside close it; `onEscape` may step back instead. */
export function MenuShell({
    name,
    chip,
    e2e,
    onClose,
    onEscape,
    children,
}: {
    /** What the dialog is called for a screen reader, "Change the state". */
    name: string;
    chip: ReactNode;
    e2e: string;
    onClose: () => void;
    onEscape?: () => void;
    children: ReactNode;
}) {
    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent
                showCloseButton={false}
                className="top-[22%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-md"
                data-e2e={e2e}
                onCloseAutoFocus={focusCursorRow}
                onEscapeKeyDown={(event) => {
                    event.preventDefault();
                    (onEscape ?? onClose)();
                }}
            >
                <DialogTitle className="sr-only">{name}</DialogTitle>
                <DialogDescription className="sr-only">
                    Pick with a number, or with the arrows and Enter. Escape closes this without a change.
                </DialogDescription>
                <div className="flex min-w-0 flex-col border-border border-b px-3 py-2">{chip}</div>
                {children}
            </DialogContent>
        </Dialog>
    );
}

export type MenuVerb = "unaccept" | "accept" | "release" | "claim" | "finish" | "confirm" | "drop" | "reopen";

/** The verb that reaches a state from the state the item has now. */
export function verbFor(target: ItemState, from: string): MenuVerb {
    switch (target) {
        case "spotted":
            return "unaccept";
        case "open":
            return from === "active" ? "release" : "accept";
        case "active":
            return "claim";
        case "fixed":
            return "finish";
        case "done":
            return from === "fixed" ? "confirm" : "finish";
        case "dropped":
            return "drop";
        case "reopened":
            return "reopen";
    }
}

type AskingVerb = "finish" | "drop" | "reopen";

function asksWords(verb: MenuVerb): verb is AskingVerb {
    return verb === "finish" || verb === "drop" || verb === "reopen";
}

export interface VerbStep {
    ref: string;
    verb: MenuVerb;
}

/**
 * The verb each item takes to reach a state, from its own state: Open releases an active item and accepts a spotted
 * one. Of several items, one that is in the state already is left alone.
 */
export function verbSteps(target: ItemState, refs: readonly string[], stateOf: (ref: string) => string): VerbStep[] {
    return refs.flatMap((ref) =>
        refs.length > 1 && stateOf(ref) === target ? [] : [{ ref, verb: verbFor(target, stateOf(ref)) }]
    );
}

const WORDS: Record<AskingVerb, { label: string; placeholder: string; run: string }> = {
    finish: {
        label: "Proof: the command, where it ran, the commit",
        placeholder: "bun run test on the Mac, commit 1a2b3c",
        run: "Finish",
    },
    drop: { label: "Why nobody will do it", placeholder: "Done another way", run: "Drop" },
    reopen: {
        label: "What is still wrong",
        placeholder: "The fix does not cover the narrow screen",
        run: "Reopen",
    },
};

/** A stand-in for the words of a verb, so a dry run judges the move itself and not the empty field. */
const DRY_WORDS = "dry run";

function dryParams(verb: MenuVerb, ref: string): Record<string, unknown> {
    switch (verb) {
        case "finish":
            return { ref, proof: DRY_WORDS };
        case "reopen":
            return { ref, why: DRY_WORDS };
        case "drop":
            return { refs: [ref], why: DRY_WORDS };
        case "claim":
        case "release":
            return { ref };
        default:
            return { refs: [ref] };
    }
}

export interface DryAnswer {
    /** Why the rules refuse the move, in the store's words. */
    refusal?: string;
    /** The state the item would have. */
    becomes?: string;
    /** What the move also does, such as waiting for the owner. */
    notes: string[];
}

function fieldOf(value: unknown, name: string): unknown {
    return typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
}

export async function readDryRun(verb: MenuVerb, ref: string, project: string): Promise<DryAnswer> {
    try {
        const reply = await callWorkLoose(verb, dryParams(verb, ref), { project, dryRun: true });
        const messages = (severity: string) =>
            reply.diagnostics.filter((entry) => entry.severity === severity).map((entry) => entry.message);

        if (!reply.ok) {
            return { refusal: messages("error").join(" "), notes: [] };
        }

        if (fieldOf(reply.data, "noop") === true) {
            return { refusal: messages("info").join(" ") || "Nothing would change.", notes: [] };
        }

        const items = fieldOf(reply.data, "items");
        const state = fieldOf(Array.isArray(items) ? items[0] : undefined, "state");
        return { ...(typeof state === "string" ? { becomes: state } : {}), notes: messages("warning") };
    } catch (error) {
        return { refusal: error instanceof Error ? error.message : String(error), notes: [] };
    }
}

/** True from the second frame on, so a menu is drawn before its dry runs start. */
export function useAfterFirstFrame(): boolean {
    const [ready, setReady] = useState(false);

    useEffect(() => {
        let inner = 0;
        const outer = requestAnimationFrame(() => {
            inner = requestAnimationFrame(() => setReady(true));
        });

        return () => {
            cancelAnimationFrame(outer);
            cancelAnimationFrame(inner);
        };
    }, []);

    return ready;
}

const MOST_DRY_REFS = 10;

/**
 * One state row's answer over the refs: refused only when every ref refuses; the notes of all, once each. `unasked`
 * counts the items no dry run was sent for, so their answer is open and the row is not refused.
 */
export function mergeAnswers(answers: (DryAnswer | undefined)[], unasked = 0): DryAnswer | undefined {
    const read = answers.filter((answer): answer is DryAnswer => answer !== undefined);

    if (read.length === 0 || read.length < answers.length) {
        return undefined;
    }

    const notes = [...new Set(read.flatMap((answer) => answer.notes))];
    const taken = read.find((answer) => answer.refusal === undefined);

    if (taken === undefined) {
        if (unasked > 0) {
            return { notes };
        }

        return { refusal: read[0]?.refusal, notes };
    }

    return { becomes: taken.becomes, notes };
}

interface Row {
    state: ItemState;
    verb: MenuVerb;
    current: boolean;
    refusal?: string;
    /** The words after the state: the verb, or what the verb leads to. */
    hint: string;
    notes: string[];
}

function rowOf(state: ItemState, from: string, several: boolean, verb: MenuVerb, answer: DryAnswer | undefined): Row {
    if (!several && state === from) {
        return { state, verb, current: true, hint: "now", notes: [] };
    }

    // A finish by somebody who may close the item does not wait for the owner, so the Fixed row says where it lands.
    const becomes = answer?.becomes;
    const hint = state === "fixed" && becomes === "done" ? `${verb}, which makes it ${stateFace(becomes).label}` : verb;
    return {
        state,
        verb,
        current: false,
        hint,
        notes: answer?.notes ?? [],
        ...(answer?.refusal !== undefined ? { refusal: answer.refusal } : {}),
    };
}

export function StateMenu({ refs, onDone }: { refs: readonly string[]; onDone: () => void }) {
    const first = refs[0];
    const item = useItem(first);
    const shown = item.data?.item;
    const project = shown?.project ?? "";
    const several = refs.length > 1;
    const { settings } = useWorkSettings(project);
    const ready = useAfterFirstFrame();
    const from = shown?.state ?? "";
    // Each item's own state decides its verb, so several items are all read before a row can be picked.
    const others = useQueries({ queries: refs.slice(1).map((ref) => workQuery("show", { ref })) });
    const othersRead = others.every((query) => !query.isPending);
    // Indexed once a render: each row asks for the state of every selected item.
    const states = new Map<string, string>();

    for (const [index, ref] of refs.entries()) {
        if (!states.has(ref)) {
            states.set(ref, others[index - 1]?.data?.item.state ?? from);
        }
    }

    const stateOf = (ref: string): string => states.get(ref) ?? from;
    const dryRefs = refs.slice(0, MOST_DRY_REFS);
    const answers = useQueries({
        queries: ITEM_STATES.flatMap((target) =>
            dryRefs.map((ref) => ({
                queryKey: ["work", "dry-run", target, verbFor(target, stateOf(ref)), ref],
                queryFn: () => readDryRun(verbFor(target, stateOf(ref)), ref, project),
                enabled: ready && shown !== undefined && othersRead && (several || target !== from),
                staleTime: 10_000,
            }))
        ),
    });
    const rows = ITEM_STATES.map((state, at) => {
        const verbs = verbSteps(state, refs, stateOf).map((step) => step.verb);

        return rowOf(
            state,
            from,
            several,
            // A verb that asks for words names the row, so the words are asked when any item needs them.
            verbs.find(asksWords) ?? verbs[0] ?? verbFor(state, from),
            mergeAnswers(
                answers.slice(at * dryRefs.length, (at + 1) * dryRefs.length).map((query) => query.data),
                refs.length - dryRefs.length
            )
        );
    });

    const client = useQueryClient();
    const writes = {
        accept: useStateVerb("accept", project),
        claim: useStateVerb("claim", project),
        release: useStateVerb("release", project),
        finish: useStateVerb("finish", project),
        confirm: useStateVerb("confirm", project),
        drop: useStateVerb("drop", project),
        reopen: useStateVerb("reopen", project),
    };
    const [asked, setAsked] = useState<{ verb: AskingVerb; state: ItemState } | undefined>();
    const [error, setError] = useState<string | undefined>();
    const [busy, setBusy] = useState(false);
    const [typed, setTyped] = useState("");
    const [picked, setPicked] = useState<string | undefined>();

    const writeOf = ({ ref, verb }: VerbStep, text: string, commits: string[]): ItemWrite => {
        const call = { project };

        switch (verb) {
            case "accept":
            case "confirm": {
                const params = { refs: [ref] };
                return { method: verb, params, project, send: () => writes[verb].mutateAsync({ params, undo: false }) };
            }
            case "drop": {
                const params = { refs: [ref], why: text };
                return { method: verb, params, project, send: () => writes.drop.mutateAsync({ params, undo: false }) };
            }
            case "unaccept": {
                const params = { refs: [ref] };
                const send = () => writeWorkLoose(client, verb, params, call).then(() => ({ data: null }));
                return { method: verb, params, project, send };
            }
            case "claim":
            case "release": {
                const params = { ref };
                return { method: verb, params, project, send: () => writes[verb].mutateAsync({ params, undo: false }) };
            }
            case "reopen": {
                const params = { ref, why: text };
                return {
                    method: verb,
                    params,
                    project,
                    send: () => writes.reopen.mutateAsync({ params, undo: false }),
                };
            }
            case "finish": {
                const params = { ref, proof: text, ...(commits.length > 0 ? { commits } : {}) };
                return {
                    method: verb,
                    params,
                    project,
                    send: () => writes.finish.mutateAsync({ params, undo: false }),
                };
            }
        }
    };

    const run = async (target: ItemState, text: string, commits: string[]) => {
        setBusy(true);
        setError(undefined);

        try {
            const all = [...refs];
            const steps = verbSteps(target, refs, stateOf);
            const verbs = [...new Set(steps.map((step) => step.verb))];
            const only = verbs.length === 1 ? verbs[0] : undefined;
            const taken = steps.map((step) => step.ref);

            // The store takes these for the whole list in one call, which is one undo entry already.
            if (only === "accept") {
                await writes.accept.mutateAsync({ params: { refs: taken } });
            } else if (only === "confirm") {
                await writes.confirm.mutateAsync({ params: { refs: taken } });
            } else if (only === "drop") {
                await writes.drop.mutateAsync({ params: { refs: taken, why: text } });
            } else if (only === "unaccept") {
                await writeWorkLoose(client, "unaccept", { refs: taken }, { project });
            } else {
                await writeEach({
                    client,
                    refs: taken,
                    done: `Moved to ${stateFace(target).label}:`,
                    writesOf: (ref) =>
                        steps.filter((step) => step.ref === ref).map((step) => writeOf(step, text, commits)),
                });
            }

            // A move that went through throws its kept words away; a refusal leaves them in the field.
            for (const verb of verbs.filter(asksWords)) {
                for (const ref of all) {
                    clearDraft(ref, verbField(verb));
                    clearDraft(ref, FINISH_COMMITS_FIELD);
                }
            }

            onDone();
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
            setBusy(false);
        }
    };

    // Filtered here and not by cmdk: cmdk moves the rows by score, and they stay moved after the words are gone,
    // which would break the printed numbers.
    const needle = typed.trim().toLowerCase();
    const matching = rows.filter((row) =>
        [row.state, stateFace(row.state).label, row.verb].some((word) => word.toLowerCase().includes(needle))
    );

    const pick = (row: Row | undefined) => {
        if (row === undefined || row.current || row.refusal !== undefined || !loaded || busy) {
            return;
        }

        if (asksWords(row.verb)) {
            setError(undefined);
            setAsked({ verb: row.verb, state: row.state });
            return;
        }

        void run(row.state, "", []);
    };

    const loaded = shown !== undefined && othersRead;

    useNumberPick(loaded ? rows.length : 0, (index) => pick(rows[index]), {
        enabled: asked === undefined,
    });

    if (first === undefined) {
        return null;
    }

    if (asked !== undefined && settings.stateFollowUp === "dialog") {
        const title = several ? `${refs.length} items` : (shown?.title ?? first);

        return (
            <VerbDialog
                ask={{ verb: asked.verb, ref: first, title }}
                busy={busy}
                error={error ?? null}
                onCancel={() => setAsked(undefined)}
                onSubmit={(text, commits) => void run(asked.state, text, commits)}
            />
        );
    }

    return (
        <MenuShell
            name="Change the state"
            chip={<ItemChip refs={refs} title={shown?.title} state={shown?.state} />}
            e2e="work-state-menu"
            onClose={onDone}
            onEscape={asked === undefined ? undefined : () => setAsked(undefined)}
        >
            {!loaded ? (
                <p className="px-4 py-3 text-muted-foreground text-sm">Reading the item…</p>
            ) : asked !== undefined ? (
                <FollowUp
                    key={`${first}:${asked.verb}`}
                    itemRef={first}
                    verb={asked.verb}
                    from={from}
                    target={asked.state}
                    notes={rows.find((row) => row.state === asked.state)?.notes ?? []}
                    count={refs.length}
                    busy={busy}
                    onBack={() => setAsked(undefined)}
                    onRun={(text, commits) => void run(asked.state, text, commits)}
                />
            ) : (
                <Command
                    loop
                    shouldFilter={false}
                    className="bg-background"
                    value={picked ?? from}
                    onValueChange={setPicked}
                >
                    <CommandInput
                        placeholder="State"
                        autoFocus
                        value={typed}
                        onValueChange={(next) => {
                            const word = next.trim().toLowerCase();
                            setTyped(next);
                            setPicked(
                                word === ""
                                    ? undefined
                                    : rows.find(
                                          (row) =>
                                              row.refusal === undefined &&
                                              stateFace(row.state).label.toLowerCase().includes(word)
                                      )?.state
                            );
                        }}
                    />
                    <CommandList>
                        <CommandEmpty>
                            <span className="flex flex-col items-center gap-2">
                                No state has these words.
                                <button type="button" className="work-link" onClick={() => setTyped("")}>
                                    Show every state
                                </button>
                            </span>
                        </CommandEmpty>
                        <CommandGroup>
                            {matching.map((row) => (
                                <CommandItem
                                    key={row.state}
                                    value={row.state}
                                    keywords={[stateFace(row.state).label, row.verb]}
                                    disabled={row.refusal !== undefined}
                                    className={MENU_ITEM_CLASS}
                                    data-state-row={row.state}
                                    onSelect={() => pick(row)}
                                >
                                    <StateGlyph state={row.state} />
                                    <span className="flex min-w-0 flex-1 flex-col">
                                        <span className="flex min-w-0 items-baseline gap-2">
                                            <span>{stateFace(row.state).label}</span>
                                            <span className="truncate text-muted-foreground text-xs">
                                                {`· ${row.hint}`}
                                            </span>
                                        </span>
                                        {row.refusal !== undefined && (
                                            <span className="text-muted-foreground text-xs">{row.refusal}</span>
                                        )}
                                    </span>
                                    {row.current && <Check aria-label="Current state" className="size-3.5" />}
                                    {typed === "" && <span className="work-ref">{rows.indexOf(row) + 1}</span>}
                                </CommandItem>
                            ))}
                        </CommandGroup>
                    </CommandList>
                </Command>
            )}
            {error !== undefined && <InlineError error={error} className="m-0 px-4 pb-3" />}
        </MenuShell>
    );
}

/** The proof or the reason, under the picked state. Enter runs the verb, Shift+Enter makes a new line. */
function FollowUp({
    itemRef,
    verb,
    from,
    target,
    notes,
    count,
    busy,
    onBack,
    onRun,
}: {
    itemRef: string;
    verb: AskingVerb;
    from: string;
    target: ItemState;
    notes: string[];
    count: number;
    busy: boolean;
    onBack: () => void;
    onRun: (text: string, commits: string[]) => void;
}) {
    const kept = useKeptField(itemRef, verbField(verb));
    const commits = useKeptField(itemRef, FINISH_COMMITS_FIELD);
    const words = WORDS[verb];
    const text = kept.text.trim();
    const form = useRef<HTMLFormElement>(null);

    return (
        <form
            ref={form}
            className="flex flex-col gap-3 p-4"
            onSubmit={(event) => {
                event.preventDefault();

                if (text.length > 0 && !busy) {
                    onRun(text, verb === "finish" ? commits.text.split(/[\s,]+/).filter((sha) => sha.length > 0) : []);
                }
            }}
            onKeyDown={(event) => {
                const button = event.target instanceof HTMLButtonElement;

                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !button) {
                    event.preventDefault();
                    form.current?.requestSubmit();
                }
            }}
        >
            <p className="m-0 flex items-center gap-2 text-sm">
                <StateGlyph state={from} />
                <span className="text-muted-foreground">{stateFace(from).label}</span>
                <span aria-hidden="true" className="text-muted-foreground">
                    ↗
                </span>
                <StateGlyph state={target} />
                <span className="font-medium">{stateFace(target).label}</span>
                <span className="ms-auto text-muted-foreground text-xs">runs {verb}</span>
            </p>
            <KeptLine field={kept} words={verbKept(verb)} e2e="work-verb-draft" />
            <Textarea
                label={words.label}
                placeholder={words.placeholder}
                value={kept.text}
                rows={3}
                autoFocus
                disabled={busy}
                description={text.length === 0 ? verbMissing(verb) : "Enter runs it; Shift+Enter makes a new line."}
                onChange={(event) => kept.set(event.target.value)}
            />
            {verb === "finish" && (
                <Input
                    label="Commits, when there are some"
                    value={commits.text}
                    placeholder="for example abc1234, def5678"
                    disabled={busy}
                    onChange={(event) => commits.set(event.target.value)}
                />
            )}
            <p className="m-0 text-muted-foreground text-xs" data-verb-effect="">
                {[verbEffect(verb, count), ...notes].join(" ")}
            </p>
            <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={onBack}>
                    Back
                </Button>
                <Button type="submit" reason={busy ? "Saving…" : text.length === 0 ? verbMissing(verb) : undefined}>
                    {words.run}
                </Button>
            </div>
        </form>
    );
}
