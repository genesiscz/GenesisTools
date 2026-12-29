import { InlineError } from "@app/work/ui/components/Failure";
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { BULK_VERB_LABEL, BULK_VERBS, requestBulk, useBulkReady } from "@app/work/ui/features/filters/bulk";
import {
    BUILTIN_VIEWS,
    foundItems,
    matchesQuery,
    parseViewSearch,
    viewPatch,
    viewsFor,
} from "@app/work/ui/features/filters/filters";
import { keyTarget, openItemProperty } from "@app/work/ui/features/filters/ItemKeys";
import { KeyCaps, KeySheet } from "@app/work/ui/features/filters/KeySheet";
import { onPaletteRequest, type PaletteRequest } from "@app/work/ui/features/filters/palette";
import { ItemChip, StateMenu } from "@app/work/ui/features/filters/StateMenu";
import { useWebViews } from "@app/work/ui/features/filters/views-store";
import { WorkerMenu } from "@app/work/ui/features/filters/WorkerMenu";
import { copyText } from "@app/work/ui/features/share/clipboard";
import { currentCommands, useCommands } from "@app/work/ui/lib/commands";
import { openCreate } from "@app/work/ui/lib/create";
import { useItem, useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { isCharacterPress, letterKeysOn, useWorkKeys, WORK_KEYS, type WorkKeyId } from "@app/work/ui/lib/keys";
import { parseWorkSearch, patchWorkSearch, type WorkSearch, type WorkView } from "@app/work/ui/lib/search";
import { selection, useSelection } from "@app/work/ui/lib/selection";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
    CommandShortcut,
} from "@genesiscz/utils/ui/components/command";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@genesiscz/utils/ui/components/dialog";
import { ITEM_STATES } from "@genesiscz/utils/work/model/vocab";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

export interface CommandMenuProps {
    /** The open project, when the page has one. */
    project?: string;
}

const SEARCH_SETTLE_MS = 200;
const SEARCH_MIN = 2;
const SEARCH_LIMIT = 12;
/** The picked row takes the strong wash, not shadcn's accent: the dashboard keeps one accent, the primary. */
const ITEM_CLASS = "data-[selected=true]:bg-[var(--work-wash-strong)] data-[selected=true]:text-foreground";

/** The Item keys of the key table, which the menu offers for the item it acts on. "set-type" types a new item only. */
type ItemKeyId = Exclude<Extract<(typeof WORK_KEYS)[number], { group: "Item" }>["id"], "set-type">;

/** Their order in the menu: what changes the item leads, so Enter on an empty menu changes the state. */
const ITEM_ACTION_ORDER: readonly ItemKeyId[] = [
    "set-state",
    "set-severity",
    "set-tags",
    "move",
    "assign",
    "claim",
    "set-due",
    "copy-ref",
    "edit",
    "create",
    "create-child",
    "select",
    "order-up",
    "order-down",
];

/** More words that find an action: "done" finds the state menu, "choose the worker" the worker menu. */
const ACTION_WORDS: Record<ItemKeyId, string> = {
    "set-state": `set the state status ${ITEM_STATES.join(" ")} finish confirm drop reopen accept release close`,
    "set-severity": "change the severity priority critical high medium low",
    "set-tags": "set the tags labels add remove",
    move: "change the parent reparent under epic",
    assign: "choose the worker assign assignee owner session me",
    claim: "claim the item take start me",
    "set-due": "change the due date day deadline",
    "copy-ref": "copy the id reference clipboard",
    edit: "rename the item title",
    create: "create a new item sibling add",
    "create-child": "create a new child subitem sub add",
    select: "select the row tick check",
    "order-up": "move the item up reorder order",
    "order-down": "move the item down reorder order",
};

const ACTIONS_GROUP = "Actions for this item";

/** The command id each action has in the registry, kept on its row. */
const ITEM_COMMAND_OF: Partial<Record<ItemKeyId, string>> = {
    "set-state": "item-state",
    "set-severity": "item-severity",
    "set-tags": "item-tags",
    assign: "item-assign",
    claim: "item-claim",
    "set-due": "item-due",
};

/** The commands the item keys register; the menu lists these actions itself, so it skips them. */
const ITEM_COMMAND_IDS = new Set(Object.values(ITEM_COMMAND_OF));

interface Pointed {
    /** The item a key would act on. */
    keys?: string;
    /** The grid row the cursor is on. */
    row?: string;
}

interface ItemPicker {
    kind: "state" | "worker";
    ref: string;
}

/** The item of the URL: the item page's ref, else the open detail of a view. */
function openItemOf(pathname: string, search: unknown): string | undefined {
    const page = /^\/item\/([^/]+)/.exec(pathname)?.[1];

    if (page !== undefined) {
        return decodeURIComponent(page);
    }

    const item = typeof search === "object" && search !== null && "item" in search ? search.item : undefined;
    return typeof item === "string" && item !== "" ? item : undefined;
}

/** Sends a key of the table to the page, so an action that only the grid can run goes through its own handler. */
function pressKeys(keys: string): void {
    const parts = keys.split("+");
    const last = parts.pop() ?? "";
    const shiftKey = parts.includes("shift");
    const named: Record<string, string> = { arrowup: "ArrowUp", arrowdown: "ArrowDown" };

    window.dispatchEvent(
        new KeyboardEvent("keydown", {
            key: named[last] ?? (shiftKey ? last.toUpperCase() : last),
            shiftKey,
            altKey: parts.includes("alt"),
            bubbles: true,
            cancelable: true,
        })
    );
}

/** The ref of the grid row the cursor is on, when a grid is on screen. */
function cursorRowRef(): string | undefined {
    return document.querySelector<HTMLElement>(".work-main [data-focused] [data-task-id]")?.dataset.taskId;
}

/** The command menu (`.` and mod+k) and the key sheet (`?`). Mounted once in the shell, on every page. */
export function CommandMenu({ project }: CommandMenuProps) {
    const [open, setOpen] = useState(false);
    const [sheet, setSheet] = useState(false);
    const [request, setRequest] = useState<PaletteRequest>({});
    const [picker, setPicker] = useState<ItemPicker>();
    // Read when the menu opens, while the page still has the focus: what the item keys and the grid cursor point at.
    const [pointed, setPointed] = useState<Pointed>({});
    // A key press to send once the menu has closed, so the dialog it opens does not lose the focus to the menu.
    const afterClose = useRef<(() => void) | undefined>(undefined);
    const navigate = useNavigate();
    const location = useRouterState({ select: (state) => state.location });
    const openItem = openItemOf(location.pathname, location.search);

    /** The item a key would act on now; read before the menu takes the focus. */
    const itemNow = (): string | undefined => {
        // Only a view with item keys has a grid cursor; elsewhere a remembered row would be a stale one.
        const hasKeys = currentCommands().some((command) => command.id === "item-state");
        return hasKeys && !location.pathname.startsWith("/item/") ? keyTarget(openItem) : openItem;
    };

    const withItem = (next: PaletteRequest): PaletteRequest => {
        if (next.only !== undefined) {
            return next;
        }

        const live = itemNow();
        setPointed({ keys: live, row: cursorRowRef() });
        return { ...next, item: next.item ?? live };
    };

    const withItemRef = useRef(withItem);
    withItemRef.current = withItem;

    useWorkKeys({
        palette: () => {
            setRequest(withItem({}));
            setOpen(true);
        },
        "palette-mod": () => {
            if (!open) {
                setRequest(withItem({}));
            }

            setOpen((was) => !was);
        },
        "copy-ref": () => {
            const ref = itemNow();

            if (ref !== undefined) {
                void copyText(ref, `Copied ${ref}`);
            }
        },
        help: () => setSheet((was) => !was),
        // The places: here, in the shell, so they work on every page, not only where the filter bar is.
        "go-overview": () => void navigate({ to: "/" }),
        "go-my-work": () => void navigate({ to: "/me" }),
        "go-recent": () => {
            setRequest({ only: "Recent" });
            setOpen(true);
        },
        "go-project": () => {
            setRequest({ only: "Projects" });
            setOpen(true);
        },
    });

    useEffect(
        () =>
            onPaletteRequest((next) => {
                setRequest(withItemRef.current(next));
                setOpen(true);
            }),
        []
    );

    return (
        <>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent
                    showCloseButton={false}
                    className="top-[18%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
                    data-e2e="work-command-menu"
                    onCloseAutoFocus={() => {
                        const run = afterClose.current;
                        afterClose.current = undefined;

                        // After the dialog has put the focus back on the page.
                        if (run !== undefined) {
                            setTimeout(run, 0);
                        }
                    }}
                    // Escape closes the menu only; without the mark the bulk bar would also clear the selection.
                    onEscapeKeyDown={(event) => {
                        event.preventDefault();
                        setOpen(false);
                    }}
                >
                    <DialogTitle className="sr-only">Command menu</DialogTitle>
                    <DialogDescription className="sr-only">
                        Find an item by its words, or run a command.
                    </DialogDescription>
                    <Palette
                        project={project}
                        request={request}
                        pointed={pointed}
                        onDone={() => setOpen(false)}
                        onPick={setPicker}
                        onAfterClose={(run) => {
                            afterClose.current = run;
                        }}
                        onShowKeys={() => {
                            setOpen(false);
                            setSheet(true);
                        }}
                    />
                </DialogContent>
            </Dialog>
            {picker?.kind === "state" && (
                <StateMenu key={picker.ref} refs={[picker.ref]} onDone={() => setPicker(undefined)} />
            )}
            {picker?.kind === "worker" && (
                <WorkerMenu key={picker.ref} refs={[picker.ref]} onDone={() => setPicker(undefined)} />
            )}
            <KeySheet open={sheet} onOpenChange={setSheet} />
        </>
    );
}

interface PaletteCommand {
    id: string;
    group: string;
    label: string;
    /** More words that find the row. */
    words?: string;
    keys?: string;
    run: () => void;
}

function keysOf(id: WorkKeyId): string | undefined {
    return WORK_KEYS.find((spec) => spec.id === id)?.keys;
}

const VIEW_COMMANDS: { view: WorkView; label: string; key: WorkKeyId }[] = [
    { view: "tree", label: "Tree view", key: "view-tree" },
    { view: "list", label: "List view", key: "view-list" },
    { view: "board", label: "Board view", key: "view-board" },
    { view: "timeline", label: "Timeline view", key: "view-timeline" },
];

function useSettled(value: string, ms: number): string {
    const [settled, setSettled] = useState(value);

    useEffect(() => {
        const timer = setTimeout(() => setSettled(value), ms);
        return () => clearTimeout(timer);
    }, [value, ms]);

    return settled;
}

interface PaletteProps {
    project?: string;
    request: PaletteRequest;
    pointed: Pointed;
    onDone: () => void;
    onPick: (picker: ItemPicker) => void;
    /** Runs a step when the menu is gone from the page. */
    onAfterClose: (run: () => void) => void;
    onShowKeys: () => void;
}

function Palette({ project, request, pointed, onDone, onPick, onAfterClose, onShowKeys }: PaletteProps) {
    const navigate = useNavigate();
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    const { settings } = useWorkSettings();
    const selected = useSelection();
    const bulkReady = useBulkReady();
    const registered = useCommands();
    const projects = useQuery(workQuery("projects", {}));
    const { views } = useWebViews();
    const [query, setQuery] = useState(request.query ?? "");
    const typed = useSettled(query.trim(), SEARCH_SETTLE_MS);
    const searching = typed.length >= SEARCH_MIN && request.only === undefined;
    // Every project is searched (W1-55); the open project's items come first.
    const items = useQuery({
        ...workQuery("list", { q: typed, limit: SEARCH_LIMIT, fields: ["ref", "title", "state", "type", "project"] }),
        enabled: searching,
        placeholderData: keepPreviousData,
    });
    const onWorkspace = project !== undefined && /^\/p\/[^/]+\/?$/.test(pathname);
    const rawSearch = useRouterState({ select: (state) => state.location.search });
    const itemRef = request.only === undefined ? request.item : undefined;
    const acted = useItem(itemRef).data?.item;
    const itemProject = acted?.project ?? project;
    const itemSettings = useWorkSettings(itemProject).settings;
    const claim = useWorkWrite("claim");

    const goWorkspace = (patch: Partial<WorkSearch>): void => {
        if (project === undefined) {
            return;
        }

        void navigate({
            to: "/p/$project",
            params: { project },
            search: (prev) => patchWorkSearch(onWorkspace ? parseWorkSearch(prev) : {}, patch),
        });
    };

    const openItem = (ref: string, itemProject: string | undefined): void => {
        const target = itemProject ?? project;

        if (settings.detailPlacement === "page" || target === undefined) {
            void navigate({ to: "/item/$ref", params: { ref } });
            return;
        }

        const here = onWorkspace && target === project;
        void navigate({
            to: "/p/$project",
            params: { project: target },
            search: (prev) => patchWorkSearch(here ? parseWorkSearch(prev) : {}, { item: ref }),
        });
    };

    const actions: PaletteCommand[] = itemRef === undefined ? [] : itemActions(itemRef);

    function itemActions(ref: string): PaletteCommand[] {
        const claimsOnAssign = itemSettings.assignKey === "claim";
        const view = onWorkspace ? (parseWorkSearch(rawSearch).view ?? itemSettings.defaultView) : undefined;
        const onRow = pointed.row === ref;

        /**
         * A property dialog of the item keys, opened for this item. Their command reads the target again when it runs,
         * and with the focus in the menu that is the grid's row, not the open detail the menu was opened from.
         */
        const byProperty = (property: "severity" | "tags" | "due"): (() => void) | undefined =>
            pointed.keys === ref && registered.some((command) => command.id === `item-${property}`)
                ? () => openItemProperty(property, ref)
                : undefined;

        /** An action only the grid can run: its own key, sent once the menu is gone. */
        const byGridKey = (id: ItemKeyId): (() => void) | undefined => {
            const keys = keysOf(id);

            if (!onRow || keys === undefined || (isCharacterPress(keys) && !letterKeysOn())) {
                return undefined;
            }

            return () => onAfterClose(() => pressKeys(keys));
        };

        const ordering = (id: ItemKeyId) => (view === "tree" ? byGridKey(id) : undefined);
        const runs: Record<ItemKeyId, (() => void) | undefined> = {
            "set-state": () => onPick({ kind: "state", ref }),
            "set-severity": byProperty("severity"),
            "set-tags": byProperty("tags"),
            "set-due": byProperty("due"),
            assign: () => onPick({ kind: "worker", ref }),
            claim: () => claim.mutate({ params: { ref }, call: { project: itemProject } }),
            "copy-ref": () => void copyText(ref, `Copied ${ref}`),
            move: byGridKey("move"),
            edit: byGridKey("edit"),
            create: byGridKey("create"),
            "create-child": byGridKey("create-child") ?? (() => openCreate({ project: itemProject, parent: ref })),
            select: byGridKey("select"),
            "order-up": ordering("order-up"),
            "order-down": ordering("order-down"),
        };
        // With the claim setting the A key claims, so it is the claim row's key.
        const keyed: Partial<Record<ItemKeyId, ItemKeyId | undefined>> = claimsOnAssign
            ? { assign: undefined, claim: "assign" }
            : {};

        return ITEM_ACTION_ORDER.flatMap((id) => {
            const run = runs[id];
            const spec = WORK_KEYS.find((entry) => entry.id === id);

            if (run === undefined || spec === undefined) {
                return [];
            }

            const keyOf = id in keyed ? keyed[id] : id;

            return [
                {
                    id: ITEM_COMMAND_OF[id] ?? `item-${id}`,
                    group: ACTIONS_GROUP,
                    label: spec.label,
                    words: ACTION_WORDS[id],
                    keys: keyOf === undefined ? undefined : keysOf(keyOf),
                    run,
                },
            ];
        });
    }

    const commands: PaletteCommand[] = [...actions];

    // The registry's commands next (New item, Undo): every view and the shell register what they can do now.
    for (const command of registered) {
        // The actions above already list what the item keys and the create host register for the item.
        if (actions.length > 0 && (ITEM_COMMAND_IDS.has(command.id) || command.id === "create-child")) {
            continue;
        }

        if (command.when?.() !== false) {
            commands.push({
                id: command.id,
                group: command.group ?? "Commands",
                label: command.title,
                keys: command.keys?.[0],
                run: command.run,
            });
        }
    }

    if (selected.size > 0 && bulkReady) {
        for (const verb of BULK_VERBS) {
            commands.push({
                id: `bulk-${verb}`,
                group: "Selection",
                label: `${BULK_VERB_LABEL[verb]} the ${selected.size} selected`,
                run: () => requestBulk(verb),
            });
        }

        commands.push({
            id: "bulk-clear",
            group: "Selection",
            label: "Clear the selection",
            run: () => selection.clear(),
        });
    }

    if (project !== undefined) {
        for (const entry of VIEW_COMMANDS) {
            commands.push({
                id: `view-${entry.view}`,
                group: "View",
                label: entry.label,
                keys: keysOf(entry.key),
                run: () => goWorkspace({ view: entry.view }),
            });
        }

        const today = new Date();

        for (const view of BUILTIN_VIEWS) {
            commands.push({
                id: `builtin-${view.id}`,
                group: "Saved views",
                label: view.name,
                run: () => goWorkspace(viewPatch(view.search(today))),
            });
        }

        for (const view of viewsFor(views, project)) {
            commands.push({
                id: `saved-${view.id}`,
                group: "Saved views",
                label: view.name,
                run: () => goWorkspace(viewPatch(parseViewSearch(view.search))),
            });
        }
    }

    commands.push(
        {
            id: "go-overview",
            group: "Go to",
            label: "Overview",
            keys: keysOf("go-overview"),
            run: () => void navigate({ to: "/" }),
        },
        {
            id: "go-my-work",
            group: "Go to",
            label: "My work",
            keys: keysOf("go-my-work"),
            run: () => void navigate({ to: "/me" }),
        }
    );

    if (project !== undefined) {
        commands.push({
            id: "go-triage",
            group: "Go to",
            label: "Triage",
            run: () => void navigate({ to: "/p/$project/triage", params: { project } }),
        });
    }

    commands.push(
        { id: "go-settings", group: "Go to", label: "Settings", run: () => void navigate({ to: "/settings" }) },
        { id: "go-keys", group: "Go to", label: "Keyboard shortcuts", keys: keysOf("help"), run: onShowKeys }
    );

    for (const name of projects.data ?? []) {
        commands.push({
            id: `project-${name}`,
            group: "Projects",
            label: name,
            run: () => void navigate({ to: "/p/$project", params: { project: name } }),
        });
    }

    const shown = commands.filter(
        (command) =>
            (request.only === undefined || command.group === request.only) &&
            matchesQuery(`${command.label} ${command.group} ${command.words ?? ""}`, query)
    );
    const named = [...new Set(shown.map((command) => command.group))];
    // With an item the menu reads: its actions, then the places. Without one, the recent places lead (M2-18):
    // they are what an empty query most often looks for.
    const leading = itemRef === undefined ? ["Recent"] : [ACTIONS_GROUP, "Go to", "View"];
    const groups = [
        ...leading.filter((group) => named.includes(group)),
        ...named.filter((group) => !leading.includes(group)),
    ];
    const found = searching ? foundItems(items.data ?? []) : [];
    const rows = [...found.filter((row) => row.project === project), ...found.filter((row) => row.project !== project)];

    const itemsGroup = rows.length > 0 && (
        <CommandGroup heading="Items in every project">
            {rows.map((row) => (
                <CommandItem
                    className={ITEM_CLASS}
                    key={row.ref}
                    value={`item-${row.ref}`}
                    data-ref={row.ref}
                    onSelect={() => {
                        openItem(row.ref, row.project);
                        onDone();
                    }}
                >
                    {row.state !== undefined && <StateGlyph state={row.state} />}
                    <span className="work-row-title">{row.title}</span>
                    {row.project !== undefined && <span className="work-ref">{row.project}</span>}
                    <span className="work-ref">{row.ref}</span>
                </CommandItem>
            ))}
        </CommandGroup>
    );

    return (
        <Command shouldFilter={false} loop className="bg-background">
            {itemRef !== undefined && (
                <div className="flex min-w-0 flex-col border-border border-b px-3 py-2" data-e2e="work-command-item">
                    <ItemChip refs={[itemRef]} title={acted?.title} state={acted?.state} />
                </div>
            )}
            <CommandInput
                placeholder={
                    request.only === "Projects" ? "Jump to a project" : "Find an item in any project, or run a command"
                }
                value={query}
                onValueChange={setQuery}
                data-e2e="work-command-input"
            />
            <CommandList className="max-h-[min(60vh,28rem)]">
                <CommandEmpty>
                    {request.only === "Projects" ? (
                        <span className="flex flex-col items-center gap-2">
                            No project has these words.
                            <button
                                type="button"
                                className="work-link"
                                onClick={() => {
                                    void navigate({ to: "/all" });
                                    onDone();
                                }}
                            >
                                Show every project
                            </button>
                        </span>
                    ) : (
                        "Nothing matches. Type a part of a title, a ref or a command."
                    )}
                </CommandEmpty>
                {searching && items.isError && (
                    <InlineError
                        error={items.error}
                        verb="read"
                        onRetry={() => void items.refetch()}
                        className="m-0 px-4 py-2"
                    />
                )}
                {searching && items.isPending && (
                    <p className="px-4 py-2 text-muted-foreground text-xs">Searching items…</p>
                )}
                {itemRef === undefined && itemsGroup}
                {groups.map((group) => (
                    <CommandGroup key={group} heading={group}>
                        {shown
                            .filter((command) => command.group === group)
                            .map((command) => (
                                <CommandItem
                                    className={ITEM_CLASS}
                                    key={command.id}
                                    value={command.id}
                                    data-command={command.id}
                                    onSelect={() => {
                                        command.run();

                                        if (command.id !== "go-keys") {
                                            onDone();
                                        }
                                    }}
                                >
                                    <span className="work-row-title">{command.label}</span>
                                    {command.keys !== undefined && (
                                        <CommandShortcut>
                                            <KeyCaps keys={command.keys} />
                                        </CommandShortcut>
                                    )}
                                </CommandItem>
                            ))}
                    </CommandGroup>
                ))}
                {itemRef !== undefined && itemsGroup}
                {/* Typed words always have a next step: the search page, with every project and the text (round 4). */}
                {request.only === undefined && query.trim() !== "" && (
                    <CommandGroup heading="Search">
                        <CommandItem
                            className={ITEM_CLASS}
                            value="search-page"
                            data-command="search-page"
                            onSelect={() => {
                                void navigate({ to: "/search", search: { q: query.trim() } });
                                onDone();
                            }}
                        >
                            <span className="work-row-title">Search every project for “{query.trim()}”</span>
                        </CommandItem>
                    </CommandGroup>
                )}
            </CommandList>
        </Command>
    );
}
