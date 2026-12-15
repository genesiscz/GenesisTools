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
import { KeyCaps, KeySheet } from "@app/work/ui/features/filters/KeySheet";
import { onPaletteRequest, type PaletteRequest } from "@app/work/ui/features/filters/palette";
import { useWebViews } from "@app/work/ui/features/filters/views-store";
import { useCommands } from "@app/work/ui/lib/commands";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useWorkKeys, WORK_KEYS, type WorkKeyId } from "@app/work/ui/lib/keys";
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
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";

export interface CommandMenuProps {
    /** The open project, when the page has one. */
    project?: string;
}

const SEARCH_SETTLE_MS = 200;
const SEARCH_MIN = 2;
const SEARCH_LIMIT = 12;
/** The picked row takes the strong wash, not shadcn's accent: the dashboard keeps one accent, the primary. */
const ITEM_CLASS = "data-[selected=true]:bg-[var(--work-wash-strong)] data-[selected=true]:text-foreground";

/** The command menu (`.` and mod+k) and the key sheet (`?`). Mounted once in the shell, on every page. */
export function CommandMenu({ project }: CommandMenuProps) {
    const [open, setOpen] = useState(false);
    const [sheet, setSheet] = useState(false);
    const [request, setRequest] = useState<PaletteRequest>({});
    const navigate = useNavigate();

    useWorkKeys({
        palette: () => {
            setRequest({});
            setOpen(true);
        },
        "palette-mod": () => {
            setRequest({});
            setOpen((was) => !was);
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
                setRequest(next);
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
                        onDone={() => setOpen(false)}
                        onShowKeys={() => {
                            setOpen(false);
                            setSheet(true);
                        }}
                    />
                </DialogContent>
            </Dialog>
            <KeySheet open={sheet} onOpenChange={setSheet} />
        </>
    );
}

interface PaletteCommand {
    id: string;
    group: string;
    label: string;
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
    onDone: () => void;
    onShowKeys: () => void;
}

function Palette({ project, request, onDone, onShowKeys }: PaletteProps) {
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

    const commands: PaletteCommand[] = [];

    // The registry's commands first (New item, Undo): every view and the shell register what they can do now.
    for (const command of registered) {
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
        { id: "go-overview", group: "Go to", label: "Overview", run: () => void navigate({ to: "/" }) },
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
            matchesQuery(`${command.label} ${command.group}`, query)
    );
    const named = [...new Set(shown.map((command) => command.group))];
    // The recent places lead the menu (M2-18): they are what an empty query most often looks for.
    const groups = named.includes("Recent") ? ["Recent", ...named.filter((group) => group !== "Recent")] : named;
    const found = searching ? foundItems(items.data ?? []) : [];
    const rows = [...found.filter((row) => row.project === project), ...found.filter((row) => row.project !== project)];

    return (
        <Command shouldFilter={false} loop className="bg-background">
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
                {rows.length > 0 && (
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
                )}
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
