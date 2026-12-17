/**
 * The keys and the command-menu commands that act on one item (W1-61, M1-19, M2-12): s state, p severity, t tags,
 * a claim, on the grid's cursor row or else on the open item. It also makes J and K follow with an open detail and
 * step through the board and the timeline (W1-46, W2-50, W2-51), moves the focus into the detail (i, W3-48) and puts
 * it back on the cursor row when the detail closes (W1-60).
 */

import { KeptLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { TagPicker } from "@app/work/ui/components/pickers";
import { verbKept, verbMissing } from "@app/work/ui/components/verb-words";
import { useGridOutline } from "@app/work/ui/features/grid/data";
import { registerCommands, type WorkCommand } from "@app/work/ui/lib/commands";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { clearDraft, useKeptField, verbField } from "@app/work/ui/lib/drafts";
import { useItem, useWorkWrite } from "@app/work/ui/lib/hooks";
import { useWorkKeys } from "@app/work/ui/lib/keys";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { allowedVerbs, type StateVerb, verbLabel } from "@app/work/ui/lib/verbs";
import { severityFace, stateFace } from "@app/work/ui/lib/vocab";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@genesiscz/utils/ui/components/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@genesiscz/utils/ui/components/dialog";
import { SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { Button } from "@ui/arc/button/button";
import { Textarea } from "@ui/arc/textarea/textarea";
import { useEffect, useRef, useState } from "react";

export type ItemProperty = "state" | "severity" | "tags";

const ITEM_CLASS = "data-[selected=true]:bg-[var(--work-wash-strong)] data-[selected=true]:text-foreground";
/** The grid draws its cursor row with data-focused; the title link of the row names the item. */
const CURSOR_LINK = ".work-main [data-focused] [data-task-id]";
const DETAIL = ".work-detail, [data-e2e='work-item-modal'], [role='dialog'][data-item-ref]";

/** The last cursor row seen, for when the grid draws no cursor (a menu or a dialog has the focus). */
let remembered: string | undefined;

function cursorRef(): string | undefined {
    if (typeof document === "undefined") {
        return undefined;
    }

    const link = document.querySelector<HTMLElement>(CURSOR_LINK);

    if (link?.dataset.taskId !== undefined) {
        remembered = link.dataset.taskId;
    }

    return (
        link?.dataset.taskId ?? (document.querySelector(".work-main [data-task-id]") === null ? undefined : remembered)
    );
}

function focusInDetail(): boolean {
    const active = typeof document === "undefined" ? null : document.activeElement;
    return active instanceof HTMLElement && active.closest(DETAIL) !== null;
}

/** The item a key acts on: the open one while the focus is in its detail, else the cursor row, else the open one. */
export function keyTarget(openItem: string | undefined): string | undefined {
    if (openItem !== undefined && focusInDetail()) {
        return openItem;
    }

    return cursorRef() ?? openItem;
}

/** The next ref of a list in reading order, from `current`; the first one when `current` is not in it. */
export function stepRef(refs: readonly string[], current: string | undefined, step: 1 | -1): string | undefined {
    if (refs.length === 0) {
        return undefined;
    }

    const at = current === undefined ? -1 : refs.indexOf(current);

    if (at === -1) {
        return step === 1 ? refs[0] : refs[refs.length - 1];
    }

    return refs[Math.min(refs.length - 1, Math.max(0, at + step))];
}

/** After React drew the grid's new cursor. */
function afterPaint(run: () => void): void {
    requestAnimationFrame(() => requestAnimationFrame(run));
}

export function ItemKeys({ project, search, onSearchChange, onOpenItem }: WorkViewProps) {
    const { settings } = useWorkSettings(project);
    const view = search.view ?? settings.defaultView;
    const onGrid = view === "tree" || view === "list";
    // The page across projects names no project: it steps through every project's rows.
    const outline = useGridOutline(project, search, project === "");
    const [asking, setAsking] = useState<{ property: ItemProperty; ref: string } | undefined>();
    const claim = useWorkWrite("claim");
    const openRef = useRef(search.item);

    const refs = (outline.data?.nodes ?? []).flatMap((node) =>
        node.match && node.type !== "project" && node.via !== "member" ? [node.ref] : []
    );

    const ask = (property: ItemProperty) => {
        const ref = keyTarget(search.item);

        if (ref !== undefined) {
            setAsking({ property, ref });
        }
    };

    const runClaim = (ref: string | undefined) => {
        if (ref !== undefined) {
            // On the page across projects the claim goes to the item's own project.
            const own = outline.data?.nodes.find((node) => node.ref === ref)?.project;
            claim.mutate({ params: { ref }, call: { project: own ?? project } });
        }
    };

    /** J and K: the grid moves its own cursor; an open detail follows it. The board and the timeline step here. */
    const step = (direction: 1 | -1) => {
        if (onGrid) {
            if (search.item !== undefined) {
                afterPaint(() => {
                    const ref = cursorRef();

                    if (ref !== undefined && ref !== openRef.current) {
                        onSearchChange({ item: ref });
                    }
                });
            }

            return;
        }

        const next = stepRef(refs, search.item, direction);

        if (next !== undefined && next !== search.item) {
            onSearchChange({ item: next });
            afterPaint(() =>
                document
                    .querySelector<HTMLElement>(
                        `[data-bar="${CSS.escape(next)}"], [data-task-id="${CSS.escape(next)}"]`
                    )
                    ?.scrollIntoView({ block: "nearest", inline: "nearest" })
            );
        }
    };

    useWorkKeys({
        next: () => step(1),
        previous: () => step(-1),
        "set-state": () => ask("state"),
        "set-severity": () => ask("severity"),
        "set-tags": () => ask("tags"),
        claim: () => runClaim(keyTarget(search.item)),
        "focus-detail": () => {
            const target = document
                .querySelector<HTMLElement>(DETAIL)
                ?.querySelector<HTMLElement>("button, a[href], input, textarea, select, [tabindex='0']");
            target?.focus();
        },
    });

    // A row that takes the focus (a click, Tab) is the cursor the menu's commands act on.
    useEffect(() => {
        const onFocus = (event: FocusEvent) => {
            const row =
                event.target instanceof HTMLElement
                    ? event.target.closest<HTMLElement>(".work-main [data-task-id]")
                    : null;

            if (row?.dataset.taskId !== undefined) {
                remembered = row.dataset.taskId;
            }
        };

        document.addEventListener("focusin", onFocus);
        return () => document.removeEventListener("focusin", onFocus);
    }, []);

    // The detail closed (Escape, its X): the focus goes back to the cursor row, so the single keys work at once.
    useEffect(() => {
        const was = openRef.current;
        openRef.current = search.item;

        if (was === undefined || search.item !== undefined) {
            return;
        }

        afterPaint(() => {
            const active = document.activeElement;

            if (active === null || active === document.body || active.closest(".work-main") === null) {
                document.querySelector<HTMLElement>(CURSOR_LINK)?.focus({ preventScroll: true });
            }
        });
    }, [search.item]);

    // The command menu offers the same actions for the item a key would act on.
    useEffect(() => {
        const target = () => keyTarget(search.item);
        const commands: WorkCommand[] = [
            { id: "item-state", title: "Change the state of the item", keys: ["s"], run: () => ask("state") },
            { id: "item-severity", title: "Set the severity of the item", keys: ["p"], run: () => ask("severity") },
            { id: "item-tags", title: "Edit the tags of the item", keys: ["t"], run: () => ask("tags") },
            { id: "item-claim", title: "Claim the item", keys: ["a"], run: () => runClaim(target()) },
        ].map((command) => ({ ...command, group: "Item", when: () => target() !== undefined }));
        return registerCommands(commands);
        // The commands read the target when they run, so they need registering once per open item only.
    }, [search.item]);

    return (
        <ItemPropertyDialog
            asking={asking}
            project={project}
            onClose={() => setAsking(undefined)}
            onOpenItem={onOpenItem}
        />
    );
}

interface ItemPropertyDialogProps {
    asking: { property: ItemProperty; ref: string } | undefined;
    project: string;
    onClose: () => void;
    onOpenItem: (ref: string) => void;
}

const TITLE: Record<ItemProperty, string> = {
    state: "Change the state",
    severity: "Set the severity",
    tags: "Edit the tags",
};
const NEEDS_WORDS: Partial<Record<StateVerb, { label: string; placeholder: string }>> = {
    finish: {
        label: "Proof: the command, where it ran, the commit",
        placeholder: "bun run test on the Mac, commit 1a2b3c",
    },
    drop: { label: "Why nobody will do it", placeholder: "Done another way" },
    reopen: { label: "What is still wrong", placeholder: "The fix does not cover the narrow screen" },
};

/**
 * The words a state move asks for, kept as the item's draft for that verb: the same draft as its dialog and the grid's
 * state menu, so Escape, Back and a reload lose nothing.
 */
function KeyWords({
    itemRef,
    verb,
    run,
    onBack,
    onRun,
}: {
    itemRef: string;
    verb: StateVerb;
    /** The verb's button, "Finish". */
    run: string;
    onBack: () => void;
    onRun: (text: string) => void;
}) {
    const kept = useKeptField(itemRef, verbField(verb));
    const need = NEEDS_WORDS[verb];
    const text = kept.text.trim();

    return (
        <form
            className="flex flex-col gap-3 p-4"
            onSubmit={(event) => {
                event.preventDefault();

                if (text.length > 0) {
                    onRun(text);
                }
            }}
        >
            <KeptLine field={kept} words={verbKept(verb)} e2e="work-verb-draft" />
            <Textarea
                label={need?.label ?? "Why"}
                placeholder={need?.placeholder}
                value={kept.text}
                autoFocus
                description={text.length === 0 ? verbMissing(verb) : undefined}
                onChange={(event) => kept.set(event.target.value)}
            />
            <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={onBack}>
                    Back
                </Button>
                <Button
                    type="submit"
                    disabled={text.length === 0}
                    title={text.length === 0 ? verbMissing(verb) : undefined}
                >
                    {run}
                </Button>
            </div>
        </form>
    );
}

/** One small dialog per key: a list to pick from (state, severity) or the tag picker. Escape closes only it. */
function ItemPropertyDialog({ asking, project, onClose }: ItemPropertyDialogProps) {
    const item = useItem(asking?.ref);
    const edit = useWorkWrite("edit");
    const writes = {
        accept: useWorkWrite("accept"),
        claim: useWorkWrite("claim"),
        release: useWorkWrite("release"),
        finish: useWorkWrite("finish"),
        confirm: useWorkWrite("confirm"),
        drop: useWorkWrite("drop"),
        reopen: useWorkWrite("reopen"),
    };
    // The verb whose words are asked; the words themselves are the item's draft for it (lib/drafts).
    const [asked, setAsked] = useState<StateVerb | undefined>();
    const [tags, setTags] = useState<string[] | undefined>();
    const [error, setError] = useState<string | undefined>();
    const [typed, setTyped] = useState("");
    const shown = item.data?.item;
    const itemProject = shown?.project ?? project;

    useEffect(() => {
        setAsked(undefined);
        setTags(undefined);
        setError(undefined);
        setTyped("");
    }, [asking]);

    if (asking === undefined) {
        return null;
    }

    const ref = asking.ref;
    const call = { project: itemProject };
    const done = (promise: Promise<unknown>) =>
        promise.then(onClose, (failure: unknown) =>
            setError(failure instanceof Error ? failure.message : String(failure))
        );

    // A move that went through throws its kept words away; a refusal leaves them in the field.
    const sent = (verb: StateVerb, promise: Promise<unknown>) => promise.then(() => clearDraft(ref, verbField(verb)));

    const runVerb = (verb: StateVerb, text?: string) => {
        switch (verb) {
            case "accept":
                return done(writes.accept.mutateAsync({ params: { refs: [ref] }, call }));
            case "confirm":
                return done(writes.confirm.mutateAsync({ params: { refs: [ref] }, call }));
            case "claim":
                return done(writes.claim.mutateAsync({ params: { ref }, call }));
            case "release":
                return done(writes.release.mutateAsync({ params: { ref }, call }));
            case "finish":
                return done(sent(verb, writes.finish.mutateAsync({ params: { ref, proof: text ?? "" }, call })));
            case "drop":
                return done(sent(verb, writes.drop.mutateAsync({ params: { refs: [ref], why: text ?? "" }, call })));
            case "reopen":
                return done(sent(verb, writes.reopen.mutateAsync({ params: { ref, why: text ?? "" }, call })));
        }
    };

    const body = () => {
        if (shown === undefined) {
            return <p className="px-4 py-3 text-muted-foreground text-sm">Reading the item…</p>;
        }

        if (asking.property === "tags") {
            const value = tags ?? shown.tags;

            return (
                <form
                    className="flex flex-col gap-3 p-4"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void done(edit.mutateAsync({ params: { ref, tags: value }, call }));
                    }}
                >
                    <TagPicker project={itemProject} value={value} onChange={setTags} autoFocus />
                    <div className="flex justify-end gap-2">
                        <Button type="button" variant="ghost" onClick={onClose}>
                            Cancel
                        </Button>
                        <Button type="submit">Save the tags</Button>
                    </div>
                </form>
            );
        }

        if (asked !== undefined) {
            return (
                <KeyWords
                    key={`${ref}:${asked}`}
                    itemRef={ref}
                    verb={asked}
                    run={verbLabel(asked, shown.state)}
                    onBack={() => setAsked(undefined)}
                    onRun={(text) => void runVerb(asked, text)}
                />
            );
        }

        const options =
            asking.property === "state"
                ? allowedVerbs(shown.state).map((verb) => ({
                      value: verb,
                      label: verbLabel(verb, shown.state),
                      run: () => (NEEDS_WORDS[verb] === undefined ? void runVerb(verb) : setAsked(verb)),
                  }))
                : [...SEVERITIES, "none" as const].map((severity) => ({
                      value: severity,
                      label: severity === "none" ? "Not judged" : (severityFace(severity)?.label ?? severity),
                      run: () =>
                          void done(
                              edit.mutateAsync({
                                  params: { ref, severity: severity === "none" ? null : severity },
                                  call,
                              })
                          ),
                  }));
        const current = asking.property === "state" ? stateFace(shown.state).label : (shown.severity ?? "none");

        return (
            <Command loop className="bg-background">
                <CommandInput
                    placeholder={asking.property === "state" ? "State" : "Severity"}
                    autoFocus
                    value={typed}
                    onValueChange={setTyped}
                    onKeyDown={(event) => {
                        // A digit picks the value with that number, as the list shows it.
                        const option = /^[1-9]$/.test(event.key) ? options[Number(event.key) - 1] : undefined;

                        if (option !== undefined && event.currentTarget.value === "") {
                            event.preventDefault();
                            option.run();
                        }
                    }}
                />
                <CommandList>
                    <CommandEmpty>
                        <span className="flex flex-col items-center gap-2">
                            No choice has these words.
                            <button type="button" className="work-link" onClick={() => setTyped("")}>
                                Show every choice
                            </button>
                        </span>
                    </CommandEmpty>
                    <CommandGroup heading={`Now: ${current}`}>
                        {options.map((option, index) => (
                            <CommandItem
                                key={option.value}
                                value={option.label}
                                className={ITEM_CLASS}
                                onSelect={option.run}
                            >
                                <span className="work-row-title">{option.label}</span>
                                {index < 9 && <span className="work-ref">{index + 1}</span>}
                            </CommandItem>
                        ))}
                    </CommandGroup>
                </CommandList>
            </Command>
        );
    };

    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent
                showCloseButton={false}
                className="top-[22%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-md"
                data-e2e="work-item-property"
                onEscapeKeyDown={(event) => {
                    event.preventDefault();
                    onClose();
                }}
            >
                <DialogTitle className="border-border border-b px-4 py-2 text-sm">
                    {TITLE[asking.property]}
                    {shown !== undefined && <span className="ms-2 text-muted-foreground">{shown.title}</span>}
                </DialogTitle>
                <DialogDescription className="sr-only">
                    Pick a value with the arrows and Enter. Escape closes this without a change.
                </DialogDescription>
                {body()}
                {error !== undefined && <InlineError error={error} className="m-0 px-4 pb-3" />}
            </DialogContent>
        </Dialog>
    );
}
