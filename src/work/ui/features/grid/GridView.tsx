/**
 * The grid of a workspace: one TanStack table in two modes. `tree` shows the outline with its levels (open and fold,
 * the open set kept per project); `list` shows the matches flat, sorted and grouped. Rows are windowed with the
 * kit, drawn with the kit's row face, and a drop on a row is one `move` of the store.
 */
import { ErrorNote, LoadingRows } from "@app/work/ui/components/notes";
import {
    CELL_FIT,
    CELL_WIDTH,
    COLUMN_LABEL,
    gridColumns,
    gridFeatures,
    KIT_CELL,
    PARENT_COLUMN,
} from "@app/work/ui/features/grid/columns";
import { GridContext, type GridContextValue } from "@app/work/ui/features/grid/context";
import { AddRow, GroupRow, ItemRow } from "@app/work/ui/features/grid/GridRow";
import { GridToolbar } from "@app/work/ui/features/grid/GridToolbar";
import { MoveDialog } from "@app/work/ui/features/grid/MoveDialog";
import { useOpenRows } from "@app/work/ui/features/grid/open-rows";
import {
    type DropZone,
    dropMove,
    expandedOf,
    filterKey,
    type GridColumn,
    type GridItem,
    listItems,
    nextOverrides,
    nextSort,
    refChars,
    sortingOf,
    stepMove,
    type Tick,
    ticksOf,
    toggledSelection,
    treeItems,
    zoneAt,
} from "@app/work/ui/features/grid/rows";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { useMove, useOutline, useWorkWrite } from "@app/work/ui/lib/hooks";
import { useWorkKeys } from "@app/work/ui/lib/keys";
import { patchOutline } from "@app/work/ui/lib/outline";
import { selection, useSelection } from "@app/work/ui/lib/selection";
import { GRID_COLUMNS, useWorkSettings } from "@app/work/ui/lib/settings";
import { DndContext, type DragEndEvent, type DragMoveEvent, DragOverlay } from "@dnd-kit/core";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { ItemType } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { type ExpandedState, functionalUpdate, type Row, useTable } from "@tanstack/react-table";
import { EmptyState } from "@ui/arc/empty-state/empty-state";
import { ArrowDown, ArrowUp } from "@ui/vitrinka/atoms/icons";
import { dropAnimation, useDragSensors } from "@ui/vitrinka/core/drag";
import { useVirtualRows } from "@ui/vitrinka/core/virtual-rows";
import { type TaskColumn, TaskList, type TaskListColumn, TaskListHead } from "@ui/vitrinka/domain/task-row";
import { X } from "lucide-react";
import {
    type MouseEvent as ReactMouseEvent,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";

export interface GridViewProps extends WorkViewProps {
    mode: "tree" | "list";
}

type GridRowModel = Row<typeof gridFeatures, GridItem>;

/** One painted line of the grid: a table row, or the quick add field placed among them. */
type Entry = { kind: "row"; row: GridRowModel } | { kind: "add" };

/** The kit's width of the ref slot, set to the longest ref the rows show. */
const REF_WIDTH: string = "--row-col-key";
/** One character of the ref font (the kit's --t-id, 12 px monospace: 0.6 em is 7.2 px, 7.4 px measured), with room. */
const REF_CHAR_PX = 7.6;

/** Where the quick add field stands and what it adds. */
interface Adding {
    /** The row it stands under; absent, it stands first. */
    after?: string;
    parent?: string;
    depth: number;
    label: string;
}

const EMPTY_NODES: OutlineNode[] = [];

/** Where the pointer is now: where the drag started plus how far it went. */
function pointerAt(event: Pick<DragMoveEvent, "activatorEvent" | "delta">): { x: number; y: number } | undefined {
    const start = event.activatorEvent;

    if (start instanceof MouseEvent) {
        return { x: start.clientX + event.delta.x, y: start.clientY + event.delta.y };
    }

    if (typeof TouchEvent !== "undefined" && start instanceof TouchEvent) {
        const touch = start.touches[0] ?? start.changedTouches[0];
        return touch === undefined ? undefined : { x: touch.clientX + event.delta.x, y: touch.clientY + event.delta.y };
    }

    return undefined;
}

/** Over the column heads while a row is dragged; a drop here takes the row out of its parent. */
function TopZone({ active }: { active: boolean }) {
    return (
        <div
            data-top-zone="true"
            className={
                active
                    ? "absolute inset-0 z-10 flex items-center justify-center border border-dashed border-[var(--primary)] bg-[var(--work-wash-strong)] text-xs text-foreground"
                    : "absolute inset-0 z-10 flex items-center justify-center border border-dashed border-[var(--work-hairline)] bg-background text-xs text-muted-foreground"
            }
        >
            Drop here to take it out of its parent
        </div>
    );
}

export function GridView({ project, search, mode, onSearchChange, onOpenItem }: GridViewProps) {
    const outline = useOutline(project, search);
    const { settings, updateSettings } = useWorkSettings();
    const nodes = outline.data?.nodes ?? EMPTY_NODES;
    const filter = filterKey(search);
    const [overrides, setOverrides] = useOpenRows(project, filter);
    const [groupsOpen, setGroupsOpen] = useState<ExpandedState>(true);
    const [focus, setFocus] = useState(-1);
    const [editing, setEditing] = useState<string>();
    const [adding, setAdding] = useState<Adding>();
    const [moving, setMoving] = useState<GridItem>();
    const [writeError, setWriteError] = useState<unknown>();
    const [drag, setDrag] = useState<{ key: string; over?: { key: string; zone: DropZone } | "top" }>();
    const selected = useSelection();
    const move = useMove(project);
    const edit = useWorkWrite("edit");
    const add = useWorkWrite("add");
    const sensors = useDragSensors();
    const scrollRef = useRef<HTMLDivElement>(null);
    const rootRef = useRef<HTMLDivElement>(null);

    const items = useMemo(() => (mode === "tree" ? treeItems(nodes) : listItems(nodes)), [nodes, mode]);
    const openLevels = settings.treeOpenLevels;
    const expanded = useMemo(
        () => (mode === "tree" ? expandedOf(items, overrides, openLevels) : groupsOpen),
        [mode, items, overrides, openLevels, groupsOpen]
    );
    const sorting = useMemo(() => (mode === "list" ? sortingOf(search.sort) : []), [mode, search.sort]);
    const grouping = useMemo(
        () => (mode === "list" && search.group !== undefined ? [search.group] : []),
        [mode, search.group]
    );
    const columns = settings.gridColumns;
    const columnOrder = useMemo(
        () => [...columns, ...GRID_COLUMNS.filter((name) => !columns.includes(name)), PARENT_COLUMN],
        [columns]
    );
    const columnVisibility = useMemo(() => {
        const visibility: Record<string, boolean> = { [PARENT_COLUMN]: false };

        for (const name of GRID_COLUMNS) {
            visibility[name] = columns.includes(name);
        }

        return visibility;
    }, [columns]);

    const table = useTable({
        features: gridFeatures,
        columns: gridColumns,
        data: items,
        getSubRows: (item) => item.subRows,
        getRowId: (item) => item.node.key,
        state: { expanded, sorting, grouping, columnVisibility, columnOrder },
        onExpandedChange: (updater) => {
            const next = functionalUpdate(updater, expanded);

            if (mode === "list") {
                setGroupsOpen(next);
                return;
            }

            setOverrides(nextOverrides(items, overrides, openLevels, next));
        },
        onSortingChange: (updater) => {
            const next = functionalUpdate(updater, sorting)[0];
            onSearchChange({ sort: next === undefined ? undefined : `${next.desc ? "-" : ""}${next.id}` });
        },
        enableSorting: mode === "list",
        enableGrouping: mode === "list",
        groupedColumnMode: false,
        // The state lives in the URL, the settings and the open set: a new read must not reset any of it.
        autoResetAll: false,
    });

    const rows = table.getRowModel().rows;
    const entries = useMemo((): Entry[] => {
        const list: Entry[] = rows.map((row) => ({ kind: "row", row }));

        if (adding === undefined) {
            return list;
        }

        let at = 0;

        if (adding.after !== undefined) {
            const anchor = list.findIndex((entry) => entry.kind === "row" && entry.row.id === adding.after);

            if (anchor >= 0) {
                const depth = rows[anchor].depth;
                at = anchor + 1;

                while (at < rows.length && rows[at].depth > depth) {
                    at++;
                }
            }
        }

        list.splice(at, 0, { kind: "add" });
        return list;
    }, [rows, adding]);

    const ticks = useMemo(() => ticksOf(items, selected), [items, selected]);
    const titles = useMemo(() => new Map(nodes.map((node) => [node.ref, node.title])), [nodes]);
    const orderedRefs = useMemo(
        () => rows.filter((row) => !row.getIsGrouped()).map((row) => row.original.node.ref),
        [rows]
    );
    const rowHeight = settings.density === "compact" ? 32 : 40;
    const cursor = Math.min(focus, entries.length - 1);
    const virtual = useVirtualRows({
        count: entries.length,
        estimate: rowHeight,
        scrollRef,
        overscan: 12,
        focusIndex: cursor,
    });

    // The cursor stays on its row when a move or a new read puts that row at another index.
    const followed = useRef<{ entries: Entry[]; cursor: number; id?: string }>({ entries, cursor });
    useLayoutEffect(() => {
        const last = followed.current;
        const entry = entries[cursor];
        const here = entry?.kind === "row" ? entry.row.id : undefined;

        if (last.entries !== entries && last.cursor === cursor && last.id !== undefined && here !== last.id) {
            const at = entries.findIndex((other) => other.kind === "row" && other.row.id === last.id);

            if (at >= 0) {
                followed.current = { entries, cursor: at, id: last.id };
                setFocus(at);
                return;
            }
        }

        followed.current = { entries, cursor, id: here };
    }, [entries, cursor]);

    // An item opened from elsewhere (the board, a link) puts the cursor on its row, once per item: also when the rows
    // arrive after the item (a fresh load), and never again on a later read.
    const placedFor = useRef<string | undefined>(undefined);
    useEffect(() => {
        if (search.item === undefined || placedFor.current === search.item) {
            return;
        }

        // A click on a row opens its item with the cursor already there; an item shown twice (in the plan tree and in
        // its handoff) keeps the row that was clicked.
        const here = entries[cursor];

        if (here?.kind === "row" && here.row.original.node.ref === search.item) {
            placedFor.current = search.item;
            return;
        }

        const at = entries.findIndex((entry) => entry.kind === "row" && entry.row.original?.node.ref === search.item);

        if (at >= 0) {
            placedFor.current = search.item;
            setFocus(at);
        }
        // The cursor is read, not followed: a move of the cursor alone must not run this again.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [search.item, entries]);

    const context = useMemo<GridContextValue>(
        () => ({ project, reportError: (error) => setWriteError(error) }),
        [project]
    );

    const columnsKey = columns.join(" ");
    const longestRef = useMemo(
        () => refChars(mode === "tree" ? nodes : items.map((item) => item.node), mode),
        [nodes, items, mode]
    );
    // The title keeps 15rem: a narrow window (the detail open beside it) scrolls the cells sideways instead, and the
    // kit's pin keeps type, ref and title in place while they pass under it.
    const rowMinWidth = `calc(var(--row-col-type) + var(--row-col-key) + 15rem + ${columns
        .flatMap((name) => (CELL_WIDTH[name] === undefined ? [] : [`var(${CELL_WIDTH[name]})`]))
        .join(" + ")} + ${(columns.length + 2) * 0.5 + 1.5}rem)`;
    const trailing = columns.filter((name) => KIT_CELL[name] !== undefined);
    const kitColumns = trailing.map((name) => KIT_CELL[name]).filter((cell): cell is TaskColumn => cell !== undefined);
    const showState = columns.includes("state");
    const sortedBy = sortingOf(search.sort)[0]?.id;
    const sortDirection = sortingOf(search.sort)[0]?.desc === true ? "descending" : "ascending";

    const focusedRow = (): GridRowModel | undefined => {
        const entry = entries[cursor];
        return entry?.kind === "row" ? entry.row : undefined;
    };

    const tickRow = useCallback(
        (item: GridItem, tick: Tick) => selection.replace(toggledSelection(selection.get(), item, tick)),
        []
    );

    const pickRow = (item: GridItem, event: ReactMouseEvent<HTMLElement>): void => {
        if (event.shiftKey) {
            selection.range(orderedRefs, item.node.ref);
            return;
        }

        tickRow(item, ticks.get(item.node.key) ?? "none");
    };

    const openRow = (ref: string): void => onOpenItem(ref);

    const startAdd = (child: boolean): void => {
        const row = focusedRow();

        if (row === undefined || row.getIsGrouped()) {
            setAdding({ depth: 0, label: "Add an item at the top level" });
            return;
        }

        const { node } = row.original;

        if (child) {
            if (mode === "tree" && !row.getIsExpanded() && row.getCanExpand()) {
                row.toggleExpanded(true);
            }

            setAdding({ after: row.id, parent: node.ref, depth: node.depth + 1, label: `Add under ${node.title}` });
            return;
        }

        const parentTitle = node.parent === undefined ? undefined : titles.get(node.parent);
        setAdding({
            after: row.id,
            parent: node.parent,
            depth: node.depth,
            label: parentTitle === undefined ? "Add an item beside it" : `Add under ${parentTitle}`,
        });
    };

    const submitAdd = (title: string, type: ItemType): void => {
        const parent = adding?.parent;
        setWriteError(undefined);
        add.mutate(
            { params: parent === undefined ? { title, type } : { title, type, parent }, call: { project } },
            { onError: (error) => setWriteError(error) }
        );
    };

    const finishEdit = (item: GridItem, title: string | undefined): void => {
        setEditing(undefined);
        const words = title?.trim();

        if (words === undefined || words.length === 0 || words === item.node.title) {
            return;
        }

        setWriteError(undefined);
        edit.mutate(
            {
                params: { ref: item.node.ref, title: words },
                call: { project },
                optimistic: (current) => patchOutline(current, [item.node.ref], { title: words }),
            },
            { onError: (error) => setWriteError(error) }
        );
    };

    const moveTo = (item: GridItem, parent: string | null): void => {
        setMoving(undefined);
        setWriteError(undefined);
        move.mutate({ ref: item.node.ref, parent }, { onError: (error) => setWriteError(error) });
    };

    // The rows are memoized, so they get one object of actions that always calls the latest handlers.
    const latest = useRef({ pickRow, finishEdit, openRow, dive: (ref: string) => onSearchChange({ under: ref }) });
    latest.current = { pickRow, finishEdit, openRow, dive: (ref: string) => onSearchChange({ under: ref }) };
    const actions = useMemo(
        () => ({
            pick: (item: GridItem, event: ReactMouseEvent<HTMLElement>) => latest.current.pickRow(item, event),
            editDone: (item: GridItem, title: string | undefined) => latest.current.finishEdit(item, title),
            open: (ref: string) => latest.current.openRow(ref),
            dive: (ref: string) => latest.current.dive(ref),
        }),
        []
    );

    useWorkKeys(
        {
            next: () => setFocus(Math.min(entries.length - 1, cursor + 1)),
            previous: () => setFocus(Math.max(0, cursor - 1)),
            open: () => {
                const row = focusedRow();

                if (row === undefined) {
                    return;
                }

                if (row.getIsGrouped()) {
                    row.toggleExpanded();
                    return;
                }

                onOpenItem(row.original.node.ref);
            },
            select: () => {
                const row = focusedRow();

                if (row !== undefined && !row.getIsGrouped()) {
                    tickRow(row.original, ticks.get(row.id) ?? "none");
                }
            },
            create: () => startAdd(false),
            "create-child": () => startAdd(true),
            edit: () => {
                const row = focusedRow();

                if (row !== undefined && !row.getIsGrouped()) {
                    setEditing(row.id);
                }
            },
            move: () => {
                const row = focusedRow();

                if (row !== undefined && !row.getIsGrouped() && row.original.node.via !== "member") {
                    setMoving(row.original);
                }
            },
            "order-up": (event) => orderStep(-1, event),
            "order-down": (event) => orderStep(1, event),
            close: () => {
                if (selected.size > 0) {
                    selection.clear();
                    return;
                }

                if (search.item !== undefined) {
                    onSearchChange({ item: undefined });
                }
            },
        },
        { enabled: editing === undefined && adding === undefined && moving === undefined }
    );

    /** A key pressed in the grid or with nothing focused, not one pressed in a panel beside it. */
    function pressedHere(target: EventTarget | null): boolean {
        return !(target instanceof Node) || target === document.body || rootRef.current?.contains(target) === true;
    }

    /** Alt and an arrow: the focused row one place up or down among its siblings, as a drop beside them would put it. */
    function orderStep(step: -1 | 1, event: KeyboardEvent): void {
        const row = focusedRow();

        // The detail's list of children answers the same keys on its own handles.
        if (mode !== "tree" || row === undefined || row.getIsGrouped() || !pressedHere(event.target)) {
            return;
        }

        const { node } = row.original;

        if (node.via === "member") {
            const handoff = node.above === null ? "its handoff" : (titles.get(node.above) ?? node.above);
            setWriteError(
                new Error(
                    `${node.title} is a task of ${handoff}, where its place is its slot. Move it where it sits in the plan tree.`
                )
            );
            return;
        }

        const wanted = stepMove(items, row.id, step);

        if (wanted === undefined) {
            return;
        }

        setWriteError(undefined);
        move.mutate(wanted, { onError: (error) => setWriteError(error) });
    }

    const rowByKey = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);

    /**
     * The row and zone under the pointer, read from the screen now. The rows are no droppables of dnd-kit: a
     * droppable registers through the drag context, and each one that a scroll mounts would render every row again.
     */
    const dropAt = (event: Pick<DragMoveEvent, "activatorEvent" | "delta">) => {
        const point = pointerAt(event);

        if (point === undefined) {
            return undefined;
        }

        for (const element of document.elementsFromPoint(point.x, point.y)) {
            if (element.closest("[data-top-zone]") !== null) {
                return "top" as const;
            }

            const row = element.closest<HTMLElement>("[data-key]");
            const key = row?.dataset.key;

            if (row !== null && key !== undefined && scrollRef.current?.contains(row) === true) {
                const box = row.getBoundingClientRect();
                return { key, zone: zoneAt(point.y, box.top, box.height) };
            }
        }

        return undefined;
    };

    const onDragMove = (event: DragMoveEvent): void => {
        const at = dropAt(event);
        setDrag((current) => {
            if (current === undefined) {
                return current;
            }

            const same =
                at === current.over ||
                (at !== undefined &&
                    at !== "top" &&
                    current.over !== undefined &&
                    current.over !== "top" &&
                    at.key === current.over.key &&
                    at.zone === current.over.zone);
            return same ? current : { key: current.key, over: at };
        });
    };

    const onDragEnd = (event: DragEndEvent): void => {
        const at = dropAt(event);
        setDrag(undefined);
        const from = rowByKey.get(String(event.active.id));

        if (from === undefined || at === undefined) {
            return;
        }

        if (at === "top") {
            if (from.original.node.via !== "root") {
                moveTo(from.original, null);
            }

            return;
        }

        const onto = rowByKey.get(at.key);
        const wanted =
            onto === undefined ? undefined : dropMove(from.original, onto.original, at.zone, onto.getIsExpanded());

        if (wanted === undefined || onto === undefined) {
            return;
        }

        if (at.zone === "into" && mode === "tree") {
            // The new child shows at once: the row it went into opens, as if the person had opened it.
            setOverrides({ ...overrides, [onto.id]: true });
        }

        setWriteError(undefined);
        move.mutate(wanted, { onError: (error) => setWriteError(error) });
    };

    if (outline.isPending) {
        return <LoadingRows />;
    }

    if (outline.isError) {
        return <ErrorNote error={outline.error} />;
    }

    const headColumns: TaskListColumn<GridColumn>[] = trailing.flatMap((name) => {
        const id = KIT_CELL[name];
        return id === undefined ? [] : [{ id, label: COLUMN_LABEL[name], sortKey: mode === "list" ? name : undefined }];
    });
    const someTicked = orderedRefs.some((ref) => selected.has(ref));
    const allTicked = orderedRefs.length > 0 && orderedRefs.every((ref) => selected.has(ref));
    const dragging = drag === undefined ? undefined : rowByKey.get(drag.key)?.original.node;

    return (
        <GridContext.Provider value={context}>
            <div
                ref={rootRef}
                className={cn("flex h-full min-h-0 flex-col", CELL_FIT)}
                style={{
                    [REF_WIDTH]: columns.includes("ref") ? `${Math.ceil(longestRef * REF_CHAR_PX) + 4}px` : "0px",
                }}
            >
                <GridToolbar
                    mode={mode}
                    count={mode === "tree" ? nodes.filter((node) => node.match).length : items.length}
                    truncated={outline.data.truncated}
                    group={search.group}
                    columns={columns}
                    onExpandAll={() => table.toggleAllRowsExpanded(true)}
                    onCollapseAll={() => table.toggleAllRowsExpanded(false)}
                    onGroupChange={(group) => onSearchChange({ group })}
                    onColumnsChange={(next) => updateSettings({ gridColumns: next })}
                    onAdd={() => setAdding({ depth: 0, label: "Add an item at the top level" })}
                />
                {writeError !== undefined && (
                    <div
                        role="alert"
                        className="work-tone-danger flex flex-none items-start gap-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-1.5 text-sm"
                    >
                        <span className="flex-1">
                            {writeError instanceof Error ? writeError.message : String(writeError)}
                        </span>
                        <button
                            type="button"
                            aria-label="Dismiss"
                            className="rounded-sm p-0.5 hover:bg-[var(--work-wash)]"
                            onClick={() => setWriteError(undefined)}
                        >
                            <X className="size-3.5" />
                        </button>
                    </div>
                )}
                {entries.length === 0 ? (
                    <EmptyState
                        title={filter === undefined ? `No open items in ${project}` : "Nothing matches this filter"}
                        description={
                            filter === undefined
                                ? `Add the first one here, or with ${toolCommand("work add")} in a terminal. Done and dropped items stay hidden unless you show them.`
                                : "Change or clear the filter above to see more items."
                        }
                        action={
                            filter === undefined && search.closed !== true ? (
                                <button
                                    type="button"
                                    className="work-link"
                                    onClick={() => onSearchChange({ closed: true })}
                                >
                                    Show done and dropped items
                                </button>
                            ) : undefined
                        }
                    />
                ) : (
                    <DndContext
                        sensors={sensors}
                        onDragStart={(event) => setDrag({ key: String(event.active.id) })}
                        onDragMove={onDragMove}
                        onDragEnd={onDragEnd}
                        onDragCancel={() => setDrag(undefined)}
                    >
                        <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto pb-12 [scrollbar-gutter:stable]">
                            <div
                                className={showState ? "px-[var(--work-pad-x)]" : "pr-[var(--work-pad-x)] pl-8"}
                                style={{ minWidth: rowMinWidth }}
                            >
                                {/* The heads scroll sideways with the rows and stay on top. */}
                                <div className="sticky top-0 z-20 bg-background">
                                    <TaskList
                                        aria-label="Column heads"
                                        columns={kitColumns}
                                        ordered
                                        pin
                                        semantics="table"
                                        motion={false}
                                    >
                                        <TaskListHead<GridColumn>
                                            columns={headColumns}
                                            sort={sortedBy}
                                            direction={sortDirection}
                                            onSort={
                                                mode === "list"
                                                    ? (name) => onSearchChange({ sort: nextSort(search.sort, name) })
                                                    : undefined
                                            }
                                            title={
                                                mode === "list" ? (
                                                    <button
                                                        type="button"
                                                        aria-pressed={sortedBy === "title"}
                                                        className="inline-flex cursor-pointer items-center gap-1 hover:text-vk-foreground"
                                                        onClick={() =>
                                                            onSearchChange({ sort: nextSort(search.sort, "title") })
                                                        }
                                                    >
                                                        Title
                                                        {sortedBy === "title" &&
                                                            (sortDirection === "ascending" ? (
                                                                <ArrowUp
                                                                    size={12}
                                                                    aria-hidden="true"
                                                                    className="shrink-0"
                                                                />
                                                            ) : (
                                                                <ArrowDown
                                                                    size={12}
                                                                    aria-hidden="true"
                                                                    className="shrink-0"
                                                                />
                                                            ))}
                                                    </button>
                                                ) : (
                                                    "Title"
                                                )
                                            }
                                            select={{
                                                checked: allTicked,
                                                indeterminate: someTicked && !allTicked,
                                                onChange: (checked) => selection.replace(checked ? orderedRefs : []),
                                                label: "Select every row",
                                            }}
                                        />
                                    </TaskList>
                                    {/* Over the column heads, so the rows do not move when a drag starts. */}
                                    {drag !== undefined && mode === "tree" && <TopZone active={drag.over === "top"} />}
                                </div>
                                <div ref={virtual.containerRef}>
                                    <TaskList
                                        aria-label={mode === "tree" ? `Tree of ${project}` : `Items of ${project}`}
                                        columns={kitColumns}
                                        ordered
                                        semantics="table"
                                        motion={false}
                                        selecting={selected.size > 0}
                                        pin
                                    >
                                        {virtual.paddingTop > 0 && (
                                            <div aria-hidden="true" style={{ height: virtual.paddingTop }} />
                                        )}
                                        {virtual.items.map((slot) => {
                                            const entry = entries[slot.index];
                                            const measure = virtual.rowProps(slot.index).ref;

                                            if (entry === undefined) {
                                                return null;
                                            }

                                            if (entry.kind === "add") {
                                                return (
                                                    <AddRow
                                                        key="grid-add"
                                                        index={slot.index}
                                                        depth={adding?.depth ?? 0}
                                                        mode={mode}
                                                        label={adding?.label ?? "Add an item"}
                                                        pending={add.isPending}
                                                        measure={measure}
                                                        onSubmit={submitAdd}
                                                        onCancel={() => setAdding(undefined)}
                                                    />
                                                );
                                            }

                                            const { row } = entry;

                                            if (row.getIsGrouped()) {
                                                return (
                                                    <GroupRow
                                                        key={row.id}
                                                        row={row}
                                                        index={slot.index}
                                                        titles={titles}
                                                        measure={measure}
                                                    />
                                                );
                                            }

                                            const { node } = row.original;
                                            const over = drag?.over;
                                            return (
                                                <ItemRow
                                                    key={row.id}
                                                    row={row}
                                                    expanded={row.getIsExpanded()}
                                                    canExpand={row.getCanExpand()}
                                                    columnsKey={columnsKey}
                                                    index={slot.index}
                                                    mode={mode}
                                                    showType={columns.includes("type")}
                                                    showRef={columns.includes("ref")}
                                                    showState={showState}
                                                    tick={ticks.get(row.id) ?? "none"}
                                                    focused={slot.index === cursor}
                                                    current={search.item === node.ref}
                                                    editing={editing === row.id}
                                                    dropZone={
                                                        over !== undefined && over !== "top" && over.key === row.id
                                                            ? over.zone
                                                            : undefined
                                                    }
                                                    canDrag={mode === "tree" && node.via !== "member"}
                                                    deeper={
                                                        mode === "tree" &&
                                                        filter === undefined &&
                                                        node.children > 0 &&
                                                        row.original.subRows.length === 0
                                                    }
                                                    measure={measure}
                                                    onOpen={actions.open}
                                                    onFocusRow={setFocus}
                                                    onTick={tickRow}
                                                    onPick={actions.pick}
                                                    onEditDone={actions.editDone}
                                                    onDive={actions.dive}
                                                />
                                            );
                                        })}
                                        {virtual.paddingBottom > 0 && (
                                            <div aria-hidden="true" style={{ height: virtual.paddingBottom }} />
                                        )}
                                    </TaskList>
                                </div>
                                {outline.data.truncated && (
                                    <p className="work-note">
                                        The read stops at its limit. Narrow the filter to see the rest.
                                    </p>
                                )}
                            </div>
                        </div>
                        <DragOverlay dropAnimation={dropAnimation(false)}>
                            {dragging !== undefined && (
                                <div className="max-w-80 truncate rounded-md border border-border bg-popover px-2 py-1 text-sm text-popover-foreground shadow-md">
                                    {dragging.title}
                                </div>
                            )}
                        </DragOverlay>
                    </DndContext>
                )}
                <MoveDialog moving={moving} nodes={nodes} onMove={moveTo} onClose={() => setMoving(undefined)} />
            </div>
        </GridContext.Provider>
    );
}
