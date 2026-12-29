/**
 * The keys and the command-menu commands that act on one item (W1-61, M1-19, M2-12): s state, p severity, t tags,
 * a worker, shift+d due day, on the grid's cursor row or else on the open item. It also makes J and K follow with an open detail and
 * step through the board and the timeline (W1-46, W2-50, W2-51), moves the focus into the detail (i, W3-48) and puts
 * it back on the cursor row when the detail closes (W1-60).
 */

import { InlineError } from "@app/work/ui/components/Failure";
import { TagPicker } from "@app/work/ui/components/pickers";
import { useNumberPick } from "@app/work/ui/components/pickers/number-pick";
import { ItemChip, MENU_ITEM_CLASS, MenuShell, StateMenu } from "@app/work/ui/features/filters/StateMenu";
import { WorkerMenu } from "@app/work/ui/features/filters/WorkerMenu";
import { useGridOutline } from "@app/work/ui/features/grid/data";
import { registerCommands, type WorkCommand } from "@app/work/ui/lib/commands";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { formatDate, parseDateInput } from "@app/work/ui/lib/dates";
import { useItem, useWorkWrite } from "@app/work/ui/lib/hooks";
import { useWorkKeys, WORK_KEYS, type WorkKeyHandlers, type WorkKeyId } from "@app/work/ui/lib/keys";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { severityFace } from "@app/work/ui/lib/vocab";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@genesiscz/utils/ui/components/command";
import { SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import { Button } from "@ui/arc/button/button";
import { type ReactNode, useEffect, useRef, useState } from "react";

export type ItemProperty = "state" | "severity" | "tags" | "worker" | "due";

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

type MenuProperty = "severity" | "tags" | "due";

/** The mounted item keys, which own the property dialogs. One view mounts one. */
const propertyOpeners = new Set<(property: MenuProperty, ref: string) => void>();

/** Opens a property dialog for exactly this item, wherever the focus is; the command menu asks this way. */
export function openItemProperty(property: MenuProperty, ref: string): void {
    for (const open of propertyOpeners) {
        open(property, ref);
    }
}

/** The keys of an action as the one key table writes them, for a command of the command menu; none when it has none. */
function keysOf(id: WorkKeyId): string[] {
    const keys = WORK_KEYS.find((spec) => spec.id === id)?.keys;
    return keys === undefined || keys === "" ? [] : [keys];
}

/** After React drew the grid's new cursor. */
function afterPaint(run: () => void): void {
    requestAnimationFrame(() => requestAnimationFrame(run));
}

interface ItemActionsInput {
    /** The item a key or a command acts on now. */
    target: () => string | undefined;
    project: string;
    /** The project a claim of this item is recorded in. */
    projectOf: (ref: string) => string | undefined;
    /** The commands of the command menu are registered again when this changes. */
    openItem: string | undefined;
}

/** The menus, keys and commands that act on one item: the list views and the item page share them. */
function useItemActions({ target, project, projectOf, openItem }: ItemActionsInput) {
    const { settings } = useWorkSettings(project);
    const [asking, setAsking] = useState<{ property: ItemProperty; ref: string } | undefined>();
    const claim = useWorkWrite("claim");
    const claimsAtOnce = settings.assignKey === "claim";

    useEffect(() => {
        const open = (property: MenuProperty, ref: string): void => setAsking({ property, ref });
        propertyOpeners.add(open);

        return () => {
            propertyOpeners.delete(open);
        };
    }, []);

    const ask = (property: ItemProperty) => {
        const ref = target();

        if (ref !== undefined) {
            setAsking({ property, ref });
        }
    };

    const runClaim = (ref: string | undefined) => {
        if (ref !== undefined) {
            claim.mutate({ params: { ref }, call: { project: projectOf(ref) ?? project } });
        }
    };

    const keys: WorkKeyHandlers = {
        "set-state": () => ask("state"),
        "set-severity": () => ask("severity"),
        "set-tags": () => ask("tags"),
        "set-due": () => ask("due"),
        assign: () => (claimsAtOnce ? runClaim(target()) : ask("worker")),
    };

    // The command menu offers the same actions for the item a key would act on.
    useEffect(() => {
        const offered: { id: string; title: string; key: WorkKeyId | undefined; run: () => void }[] = [
            { id: "item-state", title: "Change the state of the item", key: "set-state", run: () => ask("state") },
            {
                id: "item-severity",
                title: "Set the severity of the item",
                key: "set-severity",
                run: () => ask("severity"),
            },
            { id: "item-tags", title: "Edit the tags of the item", key: "set-tags", run: () => ask("tags") },
            {
                id: "item-assign",
                title: "Choose the worker of the item",
                // In claim mode the A key claims, so it is the claim command's key.
                key: claimsAtOnce ? undefined : "assign",
                run: () => ask("worker"),
            },
            {
                id: "item-claim",
                title: "Claim the item",
                key: claimsAtOnce ? "assign" : "claim",
                run: () => runClaim(target()),
            },
            { id: "item-due", title: "Set the due day of the item", key: "set-due", run: () => ask("due") },
        ];
        const commands: WorkCommand[] = offered.map(({ key, ...command }) => ({
            ...command,
            keys: key === undefined ? [] : keysOf(key),
            group: "Item",
            when: () => target() !== undefined,
        }));
        return registerCommands(commands);
        // The commands read the target when they run, so they need registering once per open item and key mode only.
    }, [openItem, claimsAtOnce]);

    const close = () => setAsking(undefined);
    let menu: ReactNode = null;

    if (asking?.property === "state") {
        menu = <StateMenu key={asking.ref} refs={[asking.ref]} onDone={close} />;
    } else if (asking?.property === "worker") {
        menu = <WorkerMenu key={asking.ref} refs={[asking.ref]} onDone={close} />;
    } else if (asking?.property === "due") {
        menu = <DueMenu key={asking.ref} itemRef={asking.ref} project={project} onDone={close} />;
    } else if (asking !== undefined) {
        menu = (
            <ItemPropertyDialog
                key={`${asking.ref}:${asking.property}`}
                itemRef={asking.ref}
                property={asking.property}
                project={project}
                onClose={close}
            />
        );
    }

    return { keys, menu };
}

/** The item keys on the item's own page, where the one item is the target and no grid holds a cursor. */
export function ItemPageKeys({ itemRef, project }: { itemRef: string; project: string }) {
    const { keys, menu } = useItemActions({
        target: () => itemRef,
        project,
        projectOf: () => project,
        openItem: itemRef,
    });
    useWorkKeys(keys);
    return menu;
}

export function ItemKeys({ project, search, onSearchChange }: WorkViewProps) {
    const { settings } = useWorkSettings(project);
    const view = search.view ?? settings.defaultView;
    const onGrid = view === "tree" || view === "list";
    // The page across projects names no project: it steps through every project's rows.
    const outline = useGridOutline(project, search, project === "");
    const openRef = useRef(search.item);

    const refs = (outline.data?.nodes ?? []).flatMap((node) =>
        node.match && node.type !== "project" && node.via !== "member" ? [node.ref] : []
    );

    const actions = useItemActions({
        target: () => keyTarget(search.item),
        project,
        // On the page across projects the claim goes to the item's own project.
        projectOf: (ref) => outline.data?.nodes.find((node) => node.ref === ref)?.project,
        openItem: search.item,
    });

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
        ...actions.keys,
        next: () => step(1),
        previous: () => step(-1),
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

    return actions.menu;
}

const DUE_PRESETS: { label: string; words: string }[] = [
    { label: "Today", words: "today" },
    { label: "Tomorrow", words: "tomorrow" },
    { label: "Next Monday", words: "next mon" },
    { label: "In 2 weeks", words: "+2w" },
    { label: "End of month", words: "eom" },
    { label: "No date", words: "" },
];

/** Shift+D: a numbered list of days, and a field for any other day in words. */
function DueMenu({ itemRef, project, onDone }: { itemRef: string; project: string; onDone: () => void }) {
    const item = useItem(itemRef);
    const shown = item.data?.item;
    const edit = useWorkWrite("edit");
    const [typed, setTyped] = useState("");
    const [inField, setInField] = useState(false);
    const [error, setError] = useState<string | undefined>();
    const parsed = typed.trim() === "" ? undefined : parseDateInput(typed);
    const rows = DUE_PRESETS.map((preset) => ({
        label: preset.label,
        due: preset.words === "" ? null : (parseDateInput(preset.words) ?? null),
    }));

    const keep = (due: string | null) => {
        if (shown === undefined) {
            return;
        }

        edit.mutateAsync({ params: { ref: itemRef, due }, call: { project: shown.project ?? project } }).then(
            onDone,
            (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))
        );
    };

    // A date typed in the field may start with a digit, so the numbers pick only while the list has the focus.
    useNumberPick(rows.length, (index) => keep(rows[index]?.due ?? null), { enabled: !inField });

    return (
        <MenuShell
            name="Set the due day"
            chip={<ItemChip refs={[itemRef]} title={shown?.title} state={shown?.state} />}
            e2e="work-due-menu"
            onClose={onDone}
        >
            {/* Focus starts on the list, so the numbers pick at once; the date field is one Tab away. */}
            <Command loop shouldFilter={false} className="bg-background outline-none" tabIndex={0} autoFocus>
                <CommandList>
                    <CommandGroup>
                        {rows.map((row, index) => (
                            <CommandItem
                                key={row.label}
                                value={row.label}
                                className={MENU_ITEM_CLASS}
                                onSelect={() => keep(row.due)}
                            >
                                <span className="flex-1">{row.label}</span>
                                <span className="text-muted-foreground text-xs">
                                    {row.due === null ? "" : formatDate(row.due, "day")}
                                </span>
                                <span className="work-ref">{index + 1}</span>
                            </CommandItem>
                        ))}
                    </CommandGroup>
                </CommandList>
            </Command>
            <form
                className="flex flex-col gap-1 border-border border-t p-3"
                onSubmit={(event) => {
                    event.preventDefault();

                    if (typeof parsed === "string" || parsed === null) {
                        keep(parsed);
                    }
                }}
            >
                <input
                    value={typed}
                    aria-label="Or type a date"
                    placeholder="Or type a date: Fri, +3d, Dec 20"
                    className="h-8 rounded-md border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring"
                    onFocus={() => setInField(true)}
                    onBlur={() => setInField(false)}
                    onChange={(event) => setTyped(event.target.value)}
                />
                <p className="m-0 px-1 text-muted-foreground text-xs">
                    {typed.trim() === ""
                        ? shown?.fields.due === undefined
                            ? "No due day now."
                            : `Now: ${formatDate(shown.fields.due, "day")}`
                        : parsed === undefined
                          ? "Not a date"
                          : parsed === null
                            ? "No date"
                            : formatDate(parsed, "day")}
                </p>
            </form>
            {error !== undefined && <InlineError error={error} className="m-0 px-4 pb-3" />}
        </MenuShell>
    );
}

interface ItemPropertyDialogProps {
    itemRef: string;
    property: "severity" | "tags";
    project: string;
    onClose: () => void;
}

/** One small dialog for the severity list or the tag picker. Escape closes only it. */
function ItemPropertyDialog({ itemRef: ref, property, project, onClose }: ItemPropertyDialogProps) {
    const item = useItem(ref);
    const edit = useWorkWrite("edit");
    const [tags, setTags] = useState<string[] | undefined>();
    const [error, setError] = useState<string | undefined>();
    const [typed, setTyped] = useState("");
    const shown = item.data?.item;
    const itemProject = shown?.project ?? project;
    const call = { project: itemProject };
    const done = (promise: Promise<unknown>) =>
        promise.then(onClose, (failure: unknown) =>
            setError(failure instanceof Error ? failure.message : String(failure))
        );
    const options = [...SEVERITIES, "none" as const].map((severity) => ({
        value: severity,
        label: severity === "none" ? "Not judged" : (severityFace(severity)?.label ?? severity),
        run: () =>
            void done(edit.mutateAsync({ params: { ref, severity: severity === "none" ? null : severity }, call })),
    }));

    useNumberPick(property === "severity" && shown !== undefined ? options.length : 0, (index) =>
        options[index]?.run()
    );

    // Filtered here and not by cmdk, which would move the rows and break the printed numbers.
    const matching = options.filter((option) => option.label.toLowerCase().includes(typed.trim().toLowerCase()));

    const body = () => {
        if (shown === undefined) {
            return <p className="px-4 py-3 text-muted-foreground text-sm">Reading the item…</p>;
        }

        if (property === "tags") {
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

        return (
            <Command loop shouldFilter={false} className="bg-background">
                <CommandInput placeholder="Severity" autoFocus value={typed} onValueChange={setTyped} />
                <CommandList>
                    <CommandEmpty>
                        <span className="flex flex-col items-center gap-2">
                            No choice has these words.
                            <button type="button" className="work-link" onClick={() => setTyped("")}>
                                Show every choice
                            </button>
                        </span>
                    </CommandEmpty>
                    <CommandGroup>
                        {matching.map((option) => (
                            <CommandItem
                                key={option.value}
                                value={option.label}
                                className={MENU_ITEM_CLASS}
                                onSelect={option.run}
                            >
                                <span className="work-row-title">{option.label}</span>
                                {(shown.severity ?? "none") === option.value && (
                                    <span className="text-muted-foreground text-xs">now</span>
                                )}
                                {typed === "" && <span className="work-ref">{options.indexOf(option) + 1}</span>}
                            </CommandItem>
                        ))}
                    </CommandGroup>
                </CommandList>
            </Command>
        );
    };

    return (
        <MenuShell
            name={property === "tags" ? "Edit the tags" : "Set the severity"}
            chip={<ItemChip refs={[ref]} title={shown?.title} state={shown?.state} />}
            e2e="work-item-property"
            onClose={onClose}
        >
            {body()}
            {error !== undefined && <InlineError error={error} className="m-0 px-4 pb-3" />}
        </MenuShell>
    );
}
