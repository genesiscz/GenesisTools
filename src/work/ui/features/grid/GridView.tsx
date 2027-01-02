/**
 * The grid of a workspace: one TanStack table in two modes. `tree` shows the outline with its levels (open and fold,
 * the open set kept per project); `list` shows the matches flat, sorted and grouped. Rows are windowed with the
 * kit, drawn as one flex line each (GridRow), and a drop on a row is one `move` of the store.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { type PathStep, pathSteps } from "@app/work/ui/components/item-path";
import { LoadingRows } from "@app/work/ui/components/notes";
import { useSessions } from "@app/work/ui/components/pickers/data";
import { workerFace, workerText } from "@app/work/ui/components/worker-face";
import { CreateAction, openCreate } from "@app/work/ui/features/create";
import { clearChips, filterChips, toggleIn } from "@app/work/ui/features/filters/filters";
import { StateMenu } from "@app/work/ui/features/filters/StateMenu";
import { WorkerMenu } from "@app/work/ui/features/filters/WorkerMenu";
import {
    CELL_WIDTH,
    DEFAULT_WIDTH,
    gridColumns,
    gridFeatures,
    isProjectNode,
    type RowFacts,
    RowFactsContext,
} from "@app/work/ui/features/grid/columns";
import { GridContext, type GridContextValue } from "@app/work/ui/features/grid/context";
import { useGridOutline, useProjectNames, useSnoozedHidden } from "@app/work/ui/features/grid/data";
import { GridHead } from "@app/work/ui/features/grid/GridHead";
import { AddRow, GroupRow, ItemRow, type RowVerb } from "@app/work/ui/features/grid/GridRow";
import { GridToolbar, type GridToolbarProps } from "@app/work/ui/features/grid/GridToolbar";
import styles from "@app/work/ui/features/grid/grid.module.css";
import { MoveDialog } from "@app/work/ui/features/grid/MoveDialog";
import { useOpenRows } from "@app/work/ui/features/grid/open-rows";
import {
    type ColumnState,
    columnStates,
    type DropZone,
    dropMove,
    dueBucket,
    estimateBucket,
    expandedOf,
    filterKey,
    type GridColumn,
    type GridItem,
    groupsAbove,
    inBucketOrder,
    itemRows,
    listItems,
    nextOverrides,
    nextSort,
    parentOf,
    refChars,
    shownColumns,
    snoozedWords,
    sortingOf,
    sortParam,
    stepMove,
    type Tick,
    ticksOf,
    toggledSelection,
    treeItems,
    updatedBucket,
    withMoved,
    withWidth,
    zoneAt,
} from "@app/work/ui/features/grid/rows";
import { TemplateStarts } from "@app/work/ui/features/power/TemplateStarts";
import { ViewShareMenu } from "@app/work/ui/features/share/CopyMenus";
import { queryWords } from "@app/work/ui/features/views/search-model";
import { onWorkCall } from "@app/work/ui/lib/api";
import type { WorkViewProps } from "@app/work/ui/lib/contracts";
import { useMove, useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { useWorkKeys } from "@app/work/ui/lib/keys";
import { publishListOrder, wantedRow, wantRow } from "@app/work/ui/lib/list-order";
import { patchOutline } from "@app/work/ui/lib/outline";
import { WORK_GROUPS, type WorkGroup } from "@app/work/ui/lib/search";
import { selection, useSelection } from "@app/work/ui/lib/selection";
import { useWorkSettings, WORK_SETTINGS_DEFAULTS, workSettingsStore } from "@app/work/ui/lib/settings";
import { DndContext, type DragEndEvent, type DragMoveEvent, DragOverlay } from "@dnd-kit/core";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { type ItemType, levelOf } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { useQuery } from "@tanstack/react-query";
import { type ExpandedState, functionalUpdate, type Row, useTable } from "@tanstack/react-table";
import { EmptyState } from "@ui/arc/empty-state/empty-state";
import { type DragNames, dropAnimation, useDragSensors, useDropWords } from "@ui/vitrinka/core/drag";
import { useVirtualRows } from "@ui/vitrinka/core/virtual-rows";
import { X } from "lucide-react";
import {
    type CSSProperties,
    type MouseEvent as ReactMouseEvent,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { toast } from "sonner";

export interface GridViewProps extends WorkViewProps {
    mode: "tree" | "list";
    /** The page across projects: every project, each under one project row (M2-1). */
    allProjects?: boolean;
}

/** The settings scope of the page across projects: its own columns, density and sort, apart from any project. */
export const ALL_PROJECTS_SCOPE = "@all";

/** The table column each group of the URL reads. */
const GROUP_COLUMN: Record<WorkGroup, GridColumn> = {
    state: "state",
    type: "type",
    severity: "severity",
    worker: "worker",
    parent: "parent",
    project: "project",
    tag: "tags",
    due: "due",
    updated: "updated",
    estimate: "estimate",
};

const SCROLL_KEY = "gt-work-grid-scroll";
/** How many frames a restored scroll place waits for the rows to grow tall enough (about half a second). */
const RESTORE_FRAMES = 30;
function sessionRead(key: string): string | null {
    try {
        return typeof sessionStorage === "undefined" ? null : sessionStorage.getItem(key);
    } catch {
        return null;
    }
}

function sessionWrite(key: string, value: string): void {
    try {
        sessionStorage.setItem(key, value);
    } catch (error) {
        console.debug("[work] the grid place was not kept", error);
    }
}

type GridRowModel = Row<typeof gridFeatures, GridItem>;

/** One painted line of the grid: a table row, or the quick add field placed among them. */
type Entry = { kind: "row"; row: GridRowModel } | { kind: "add" };

/** The index of the item row that matches. A group header is never it: its `original` is the first item under it. */
function itemAt(entries: readonly Entry[], matches: (node: OutlineNode) => boolean): number {
    return entries.findIndex(
        (entry) => entry.kind === "row" && !entry.row.getIsGrouped() && matches(entry.row.original.node)
    );
}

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
    /** The project the new item goes to; absent, the page's project. */
    project?: string;
}

const EMPTY_NODES: OutlineNode[] = [];

/** The default widths of the kit's own cells, set on the grid's root over the kit's; a dragged width wins. */
const CELL_FIT =
    "[--row-col-state:6.25rem] [--row-col-pri:4.5rem] [--row-col-assignee:13rem] [--row-col-reporter:9.25rem] [--row-col-labels:10rem] [--row-col-progress:4rem] [--row-col-due:4rem] [--row-col-stamp:4rem]";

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
                    ? "absolute inset-0 z-10 flex items-center justify-center rounded-full border border-dashed border-[var(--primary)] bg-[var(--work-wash-strong)] text-xs text-foreground"
                    : "absolute inset-0 z-10 flex items-center justify-center rounded-full border border-dashed border-[var(--work-hairline)] bg-background text-xs text-muted-foreground"
            }
        >
            Drop here to take it out of its parent
        </div>
    );
}

/** The list without one value, case-insensitively; undefined when nothing is left. */
function without(list: readonly string[] | undefined, value: string): string[] | undefined {
    const kept = (list ?? []).filter((one) => one.toLowerCase() !== value.toLowerCase());
    return kept.length > 0 ? kept : undefined;
}

/** The toolbar's actions as stable wrappers: the grid swaps what they do on each draw (W1-63). */
type ToolbarActions = Pick<
    GridToolbarProps,
    | "onExpandAll"
    | "onCollapseAll"
    | "onGroupChange"
    | "onClearSort"
    | "onHideContainersChange"
    | "onListPathChange"
    | "onColumnsChange"
    | "onTimeTextChange"
    | "onAdd"
> & { onProjectsChange: (picked: string[]) => void };

/** Done and dropped: what a project holds when it has no open item. */
const CLOSED_STATES = ["done", "dropped"] as const;

/**
 * The grid's empty states (principle 19), each named for what it is, with the next step as a control: the filters
 * hide every row (clear them), only done or dropped items exist (show them, or make a new one), or nothing exists yet
 * (make the first one here, the project filled in). A snoozed item hidden until its day is said, with "Show them".
 */
function GridEmpty({
    project,
    allProjects,
    pageName,
    search,
    snoozedHidden,
    snoozedCut,
    onSearchChange,
}: {
    project: string;
    allProjects: boolean;
    pageName: string;
    search: WorkViewProps["search"];
    snoozedHidden: number;
    snoozedCut: boolean;
    onSearchChange: WorkViewProps["onSearchChange"];
}) {
    // Showing closed or snoozed items narrows nothing, so it does not count as a filter here.
    const narrowed =
        filterKey({ ...search, closed: undefined, snoozed: search.snoozed === "only" ? "only" : undefined }) !==
        undefined;
    const closedShown = search.closed === true;
    const closed = useQuery({
        ...workQuery("count", { ...(allProjects ? {} : { project }), state: [...CLOSED_STATES] }),
        enabled: !narrowed && !closedShown,
    });
    const closedCount = closed.data?.count;
    const newItem = <CreateAction label="New item" prefill={allProjects ? {} : { project }} />;
    const snoozed =
        snoozedHidden > 0 ? (
            <span
                className="flex items-center gap-1 text-[0.8125rem] text-muted-foreground"
                data-snoozed-hidden={snoozedHidden}
            >
                {snoozedWords(snoozedHidden, snoozedCut)}
                <button type="button" className="work-link" onClick={() => onSearchChange({ snoozed: "show" })}>
                    Show them
                </button>
            </span>
        ) : null;

    if (narrowed) {
        return (
            <EmptyState
                title="Nothing matches the filters"
                description={`The filters hide every item of ${pageName}.`}
                action={
                    <span className="flex flex-col items-center gap-2">
                        <button
                            type="button"
                            className="work-link"
                            data-e2e="work-grid-clear-filter"
                            onClick={() => onSearchChange({ ...clearChips(), q: undefined })}
                        >
                            Clear the filters
                        </button>
                        {snoozed}
                    </span>
                }
            />
        );
    }

    if (!closedShown && closedCount !== undefined && closedCount > 0) {
        return (
            <EmptyState
                title={`Every item of ${pageName} is done or dropped`}
                description={
                    closedCount === 1
                        ? "One done or dropped item is hidden."
                        : `${closedCount} done or dropped items are hidden.`
                }
                action={
                    <span className="flex flex-col items-center gap-2">
                        <span className="flex flex-wrap items-center justify-center gap-2">
                            <button
                                type="button"
                                className="work-link"
                                onClick={() => onSearchChange({ closed: true })}
                            >
                                Show done and dropped
                            </button>
                            {newItem}
                        </span>
                        {snoozed}
                    </span>
                }
            />
        );
    }

    return (
        <EmptyState
            title={closedShown || closedCount === 0 ? `No items in ${pageName} yet` : `No open items in ${pageName}`}
            description={snoozedHidden > 0 ? "Only snoozed items are here." : "Make the first one here."}
            action={
                <span className="flex flex-col items-center gap-2">
                    {newItem}
                    {!allProjects && <TemplateStarts project={project} />}
                    {snoozed}
                </span>
            }
        />
    );
}

export function GridView({ project, search, mode, onSearchChange, onOpenItem, allProjects = false }: GridViewProps) {
    const outline = useGridOutline(project, search, allProjects);
    const { count: snoozedHidden, cut: snoozedCut } = useSnoozedHidden(project, search, allProjects);
    const words = useMemo(() => queryWords(search.q ?? ""), [search.q]);
    const scope = allProjects ? ALL_PROJECTS_SCOPE : project;
    const [settings, writeSettings] = useWorkSettings(scope);
    const projectNames = useProjectNames();
    const fetched = outline.data?.nodes ?? EMPTY_NODES;
    // The open item keeps its row when a change elsewhere takes it out of the read (W2-18): at its old place, until
    // the panel closes or another item opens.
    const keptOpen = useRef<{ node: OutlineNode; at: number } | undefined>(undefined);
    const nodes = useMemo(() => {
        const open = search.item;
        const at = open === undefined ? -1 : fetched.findIndex((node) => node.ref === open);

        if (open === undefined || at >= 0) {
            keptOpen.current = open === undefined ? undefined : { node: fetched[at] as OutlineNode, at };
            return fetched;
        }

        const kept = keptOpen.current;

        if (kept === undefined || kept.node.ref !== open) {
            return fetched;
        }

        return [...fetched.slice(0, kept.at), kept.node, ...fetched.slice(kept.at)];
    }, [fetched, search.item]);
    const filter = filterKey(search);
    const [overrides, setOverrides] = useOpenRows(scope, filter);
    const [groupsOpen, setGroupsOpen] = useState<ExpandedState>(true);
    const [focus, setFocus] = useState(-1);
    // The state or worker menu a row's own menu opened; the S and A keys open theirs in ItemKeys.
    const [asking, setAsking] = useState<{ menu: "set-state" | "set-worker"; ref: string } | undefined>();
    const [editing, setEditing] = useState<string>();
    const [adding, setAdding] = useState<Adding>();
    const [moving, setMoving] = useState<GridItem>();
    const [writeError, setWriteError] = useState<unknown>();
    const [drag, setDrag] = useState<{ key: string; over?: { key: string; zone: DropZone } | "top" }>();
    const selected = useSelection();
    const move = useMove(project);
    const edit = useWorkWrite("edit");
    const add = useWorkWrite("add");
    const unsnooze = useWorkWrite("unsnooze");
    const sensors = useDragSensors();
    const scrollRef = useRef<HTMLDivElement>(null);
    // The scroller mounts after the rows when the page comes back from an item (W3-6): its arrival restores the place.
    const [scrollerMounted, setScrollerMounted] = useState(false);
    const scrollerRef = useCallback((element: HTMLDivElement | null) => {
        scrollRef.current = element;
        setScrollerMounted(element !== null);
    }, []);
    const rootRef = useRef<HTMLDivElement>(null);
    /** The ref of an item this grid just added: the cursor goes to its row once the row is there (M1-27). */
    const pendingFocus = useRef<string | undefined>(undefined);

    const hideContainers = mode === "list" && settings.hideContainers;
    // "<shown> of <total>": the same read with the filters and the words off, only while one is on. Closed and snoozed
    // widen what a read holds, so they stay as they are.
    const narrowed =
        search.q !== undefined || filterChips(search).some(({ id }) => id !== "closed" && id !== "snoozed");
    const whole = useGridOutline(
        project,
        { ...search, ...clearChips(), q: undefined, closed: search.closed, snoozed: search.snoozed },
        allProjects,
        narrowed
    );
    const total = useMemo(() => {
        if (!narrowed || whole.data === undefined) {
            return undefined;
        }

        if (mode === "tree") {
            return whole.data.nodes.filter((node) => node.match).length;
        }

        return listItems(whole.data.nodes).filter(
            (item) => !hideContainers || isProjectNode(item.node) || levelOf(item.node.type as ItemType) !== "container"
        ).length;
    }, [narrowed, whole.data, mode, hideContainers]);
    const items = useMemo(() => {
        if (mode === "tree") {
            return treeItems(nodes);
        }

        const list = listItems(nodes);
        return hideContainers
            ? list.filter((item) => isProjectNode(item.node) || levelOf(item.node.type as ItemType) !== "container")
            : list;
    }, [nodes, mode, hideContainers]);
    const openLevels = settings.treeOpenLevels;
    const expanded = useMemo(
        () => (mode === "tree" ? expandedOf(items, overrides, openLevels) : groupsOpen),
        [mode, items, overrides, openLevels, groupsOpen]
    );
    // The URL's sort wins; without one the page's default sort from the settings holds ("manual" in the URL keeps the
    // manual order where a default exists).
    const sortText = search.sort ?? (settings.sort.length > 0 ? settings.sort.join(",") : undefined);
    const sortKeys = useMemo(() => sortingOf(sortText), [sortText]);
    // The grouping is the URL's, else the one this page remembers (two levels, M2-14).
    const group = search.group ?? WORK_GROUPS.find((name) => name === settings.groupBy[0]);
    const then = search.group !== undefined ? search.thenBy : WORK_GROUPS.find((name) => name === settings.groupBy[1]);
    const sorting = useMemo(() => (mode === "list" ? sortKeys : []), [mode, sortKeys]);
    const grouping = useMemo(() => {
        if (mode !== "list" || group === undefined) {
            return [];
        }

        const first = GROUP_COLUMN[group];
        const second = then === undefined ? undefined : GROUP_COLUMN[then];
        return second === undefined || second === first ? [first] : [first, second];
    }, [mode, group, then]);
    // A group of buckets (severity, due day, last change, estimate) comes in the buckets' order, not in the order first seen.
    const tableItems = useMemo(() => {
        const first = grouping[0];
        const bucketOf =
            first === "due"
                ? (item: GridItem) => dueBucket(item.node.due, item.node.state)
                : first === "updated"
                  ? (item: GridItem) => updatedBucket(item.node.updatedTs)
                  : first === "estimate"
                    ? (item: GridItem) => estimateBucket(item.node.estimate)
                    : first === "severity"
                      ? (item: GridItem) => item.node.severity ?? ""
                      : undefined;
        return bucketOf === undefined || first === undefined ? items : inBucketOrder(items, first, bucketOf);
    }, [items, grouping]);

    // Every column in its order, shown or hidden, with its width: the settings of this page's scope. The tree and the
    // list each keep their own set once a person changes one; until then both use the shared set (M2-32).
    const viewSet = settings.viewColumns[mode];
    const states = useMemo(
        () =>
            viewSet === undefined
                ? columnStates(settings.columns, settings.gridColumns, WORK_SETTINGS_DEFAULTS.columns)
                : columnStates(
                      viewSet,
                      viewSet.filter((column) => column.visible).map((column) => column.id),
                      WORK_SETTINGS_DEFAULTS.columns
                  ),
        [viewSet, settings.columns, settings.gridColumns]
    );
    const columns = useMemo(() => shownColumns(states), [states]);
    const columnOrder = useMemo(() => states.map((column) => column.id), [states]);
    const columnVisibility = useMemo(() => {
        const visibility: Record<string, boolean> = {};

        for (const column of states) {
            visibility[column.id] = column.visible;
        }

        return visibility;
    }, [states]);

    /**
     * A change of the columns is the set of this view (tree or list) only (M2-32), and goes where this page keeps its
     * columns: the page across projects and a project that has its own columns keep their own; any other project
     * writes the global set. The shared set (`columns`) changes only on the Settings page.
     */
    const saveColumns = useCallback(
        (next: ColumnState[]) => {
            const own = workSettingsStore().get().doc.projects[scope];
            const hasOwn = own?.columns !== undefined || own?.viewColumns !== undefined;
            writeSettings(
                { viewColumns: { ...settings.viewColumns, [mode]: next } },
                allProjects || hasOwn ? "project" : "global"
            );
        },
        [scope, allProjects, writeSettings, settings.viewColumns, mode]
    );

    const table = useTable({
        features: gridFeatures,
        columns: gridColumns,
        data: tableItems,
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
            onSearchChange({ sort: sortParam(functionalUpdate(updater, sorting)) });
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
    // The visible items in order, for the detail's "3 / 12" and its walk: a project row is no item, and an item that
    // stands twice counts once.
    const walkRefs = useMemo(
        () => [
            ...new Set(
                rows
                    .filter((row) => !row.getIsGrouped() && !isProjectNode(row.original.node))
                    .map((row) => row.original.node.ref)
            ),
        ],
        [rows]
    );
    useEffect(() => publishListOrder(`${scope}:${mode}`, walkRefs), [scope, mode, walkRefs]);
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

        if (here?.kind === "row" && !here.row.getIsGrouped() && here.row.original.node.ref === search.item) {
            placedFor.current = search.item;
            return;
        }

        const at = itemAt(entries, (node) => node.ref === search.item);

        if (at >= 0) {
            placedFor.current = search.item;
            setFocus(at);
        }
        // The cursor is read, not followed: a move of the cursor alone must not run this again.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [search.item, entries]);

    // Coming back from an item's page: the row of that item takes the cursor, also when the window has not drawn it.
    useEffect(() => {
        const ref = wantedRow();

        if (ref === undefined) {
            return;
        }

        const at = itemAt(entries, (node) => node.ref === ref);

        if (at >= 0) {
            wantRow(undefined);
            setFocus(at);
        }
    }, [entries]);

    // The open item leaves the rows when it changes elsewhere (dropped or finished in another session, W2-18): say so,
    // so the row does not vanish without a word. The drawer stays open on the item.
    const hadOpen = useRef(false);
    useEffect(() => {
        if (search.item === undefined || outline.data === undefined) {
            hadOpen.current = false;
            return;
        }

        const here = fetched.some((node) => node.ref === search.item);

        if (hadOpen.current && !here) {
            toast(`${search.item} changed elsewhere and the filter hides it now; its row stays until you close it.`, {
                id: `work-left-${search.item}`,
            });
        }

        hadOpen.current = here;
    }, [search.item, fetched, outline.data]);

    // Read through a ref, so a new search does not hand every row a new context.
    const tagFilter = useRef({ search, onSearchChange });
    tagFilter.current = { search, onSearchChange };
    const toolbarLatest = useRef<ToolbarActions | null>(null);
    const toolbar = useMemo<ToolbarActions>(
        () => ({
            onExpandAll: () => toolbarLatest.current?.onExpandAll(),
            onCollapseAll: () => toolbarLatest.current?.onCollapseAll(),
            onGroupChange: (first, second) => toolbarLatest.current?.onGroupChange(first, second),
            onClearSort: () => toolbarLatest.current?.onClearSort(),
            onHideContainersChange: (hide) => toolbarLatest.current?.onHideContainersChange(hide),
            onListPathChange: (show) => toolbarLatest.current?.onListPathChange(show),
            onColumnsChange: (states) => toolbarLatest.current?.onColumnsChange(states),
            onTimeTextChange: (text) => toolbarLatest.current?.onTimeTextChange(text),
            onAdd: () => toolbarLatest.current?.onAdd(),
            onProjectsChange: (picked) => toolbarLatest.current?.onProjectsChange(picked),
        }),
        []
    );
    const filterByTag = useCallback((tag: string, exclude: boolean) => {
        const { search: now, onSearchChange: change } = tagFilter.current;
        change(
            exclude
                ? { notTag: toggleIn(now.notTag, tag), tag: without(now.tag, tag) }
                : { tag: toggleIn(now.tag, tag), notTag: without(now.notTag, tag) }
        );
    }, []);
    // A wait filter (the Waiting for someone view among them) names whom each row waits for, in the column or, while the
    // column is hidden, beside the title.
    const waitFiltered = search.waiting?.some((value) => value.toLowerCase() !== "none") === true;
    const waitBadge = waitFiltered && !states.some((column) => column.id === "waiting" && column.visible);
    // The list names where each row hangs, so rows with the same title differ (W-13); the tree shows it by its levels.
    const listPath = mode === "list" && settings.listPath;
    const under = search.under;
    const pathOf = useMemo(() => {
        if (!listPath) {
            return undefined;
        }

        const byRef = new Map<string, OutlineNode>();

        for (const node of nodes) {
            if (!byRef.has(node.ref)) {
                byRef.set(node.ref, node);
            }
        }

        // Across projects the row puts its project first: two rows of one title often differ only by it.
        return (node: OutlineNode): readonly PathStep[] => pathSteps(node, byRef, under);
    }, [listPath, nodes, under]);
    const context = useMemo<GridContextValue>(
        () => ({
            project,
            allProjects,
            titles,
            staleDays: settings.staleDays,
            time: settings.time,
            reportError: (error) => setWriteError(error),
            words,
            ...(settings.changes.mark && settings.changes.seen !== null ? { seenTs: settings.changes.seen.ts } : {}),
            ...(settings.tagClick === "filter" ? { onTagFilter: filterByTag } : {}),
            ...(waitBadge ? { waitBadge } : {}),
            ...(pathOf !== undefined ? { pathOf } : {}),
        }),
        [
            project,
            allProjects,
            titles,
            settings.staleDays,
            settings.time,
            words,
            settings.changes,
            settings.tagClick,
            filterByTag,
            waitBadge,
            pathOf,
        ]
    );

    // One map of worker faces per draw, so no row reads the sessions for itself.
    const sessions = useSessions();
    const rowFacts = useMemo<RowFacts>(() => {
        const faces: Map<string, ReturnType<typeof workerFace>> = new Map();

        for (const node of nodes) {
            if (node.worker !== undefined && !faces.has(workerText(node.worker))) {
                faces.set(workerText(node.worker), workerFace(node.worker, sessions.data));
            }

            if (node.maker !== undefined && !faces.has(node.maker)) {
                faces.set(node.maker, workerFace(node.maker, sessions.data));
            }
        }

        return { facts: settings.rowFacts, faces };
    }, [nodes, sessions.data, settings.rowFacts]);
    const columnsKey = columns.join(" ");
    const longestRef = useMemo(
        () => refChars(mode === "tree" ? nodes : items.map((item) => item.node), mode),
        [nodes, items, mode]
    );
    const showState = columns.includes("state");
    const refPx = columns.includes("ref") ? Math.ceil(longestRef * REF_CHAR_PX) + 4 : 0;
    const widthOf = useCallback(
        (name: GridColumn): number => states.find((column) => column.id === name)?.width ?? DEFAULT_WIDTH[name] ?? 64,
        [states]
    );
    const widthVars = useMemo(() => {
        const vars: Record<string, string> = {};

        for (const column of states) {
            const name = CELL_WIDTH[column.id];

            if (column.width !== undefined && name !== undefined && column.id !== "title") {
                vars[name] = `${column.width}px`;
            }
        }

        return vars;
    }, [states]);

    /** A dragged edge: the variable moves with the pointer, and the width is kept when it is let go. */
    const resize = (name: GridColumn, width: number | undefined, done: boolean): void => {
        const variable = CELL_WIDTH[name];

        if (!done) {
            if (variable !== undefined && width !== undefined) {
                rootRef.current?.style.setProperty(variable, `${Math.max(40, Math.round(width))}px`);
            }

            return;
        }

        saveColumns(withWidth(states, name, width));
    };

    // The grid's scroll comes back after a reload, with the open row in view (W3-7).
    const scrollKey = `${SCROLL_KEY}:${scope}:${mode}`;
    const restored = useRef(false);
    useLayoutEffect(() => {
        if (restored.current || nodes.length === 0 || scrollRef.current === null) {
            return;
        }

        restored.current = true;
        const kept = Number(sessionRead(scrollKey));

        if (!(kept > 0)) {
            return;
        }

        // The rows can grow a few frames after the data (widths, the drag layer); the place is set until it fits.
        const scroller = scrollRef.current;
        let frames = 0;
        const place = (): void => {
            scroller.scrollTop = kept;

            if (Math.abs(scroller.scrollTop - kept) > 1 && frames < RESTORE_FRAMES) {
                frames += 1;
                requestAnimationFrame(place);
            }
        };
        place();
    }, [nodes.length, scrollKey, scrollerMounted]);
    const keepScroll = useRef<number | undefined>(undefined);
    const lastScroll = useRef<number | undefined>(undefined);
    // Leaving the grid (an item on its own page, W3-6) keeps the place, also within the pause of the scroll write.
    useEffect(() => {
        return () => {
            window.clearTimeout(keepScroll.current);

            // A detached scroller reads 0, so the last place read while it was on screen is written.
            if (lastScroll.current !== undefined) {
                sessionWrite(scrollKey, String(lastScroll.current));
            }
        };
    }, [scrollKey]);
    // The page this grid lives on: a scroll that comes after the address went to an item is the browser emptying it.
    const homePath = useRef(typeof window === "undefined" ? "" : window.location.pathname);
    const onScroll = (): void => {
        const scroller = scrollRef.current;

        // Rows that leave (the page going to an item, W3-6) scroll the scroller to 0: that is no place.
        if (
            scroller === null ||
            window.location.pathname !== homePath.current ||
            scroller.scrollHeight <= scroller.clientHeight
        ) {
            return;
        }

        lastScroll.current = scroller.scrollTop;

        if (keepScroll.current !== undefined) {
            return;
        }

        keepScroll.current = window.setTimeout(() => {
            keepScroll.current = undefined;

            if (lastScroll.current !== undefined) {
                sessionWrite(scrollKey, String(lastScroll.current));
            }
        }, 200);
    };

    // One tab stop for the rows (W2-52): the title link of the cursor's row, else of the first row. The cells' buttons
    // and boxes stay reachable by the grid keys, so Tab leaves the rows in one press. A row that paints new buttons
    // (a menu, an edit) is caught by the observer.
    useEffect(() => {
        const scroller = scrollRef.current;

        if (scroller === null) {
            return;
        }

        let frame = 0;
        const rove = (): void => {
            frame = 0;
            const active =
                scroller.querySelector<HTMLElement>(`[data-row-index="${cursor}"]`) ??
                scroller.querySelector<HTMLElement>("[data-row-link]");

            for (const element of scroller.querySelectorAll<HTMLElement>(
                "[role=row] a[href], [role=row] button, [role=row] input, [data-row-link]"
            )) {
                const tabIndex = element === active ? 0 : -1;

                if (element.tabIndex !== tabIndex && !element.matches("input[type=text], textarea")) {
                    element.tabIndex = tabIndex;
                }
            }
        };
        const observer = new MutationObserver(() => {
            if (frame === 0) {
                frame = requestAnimationFrame(rove);
            }
        });

        rove();
        observer.observe(scroller, { childList: true, subtree: true });
        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
        };
    }, [cursor, scrollerMounted]);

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

    /** C and Shift C: the create panel, or the add row in the list, as the settings say. */
    const startAdd = (child: boolean): void => {
        const row = focusedRow();

        if (settings.createWith === "panel") {
            const node = row === undefined || row.getIsGrouped() ? undefined : row.original.node;

            if (node === undefined) {
                openCreate(allProjects ? {} : { project });
                return;
            }

            const parent = isProjectNode(node) ? undefined : child ? node.ref : parentOf(node);
            openCreate({
                project: node.project,
                ...(parent !== undefined && !parent.startsWith("project:") ? { parent } : {}),
            });
            return;
        }

        if (row === undefined || row.getIsGrouped()) {
            if (!allProjects) {
                setAdding({ depth: 0, label: "Add an item at the top level" });
            }

            return;
        }

        startAddAt(row, child);
    };

    function startAddAt(row: GridRowModel, child: boolean): void {
        const { node } = row.original;

        if (isProjectNode(node)) {
            // A project row: the new item goes to the top of that project.
            if (mode === "tree" && !row.getIsExpanded() && row.getCanExpand()) {
                row.toggleExpanded(true);
            }

            setAdding({ after: row.id, depth: 1, label: `Add an item to ${node.project}`, project: node.project });
            return;
        }

        if (child) {
            if (mode === "tree" && !row.getIsExpanded() && row.getCanExpand()) {
                row.toggleExpanded(true);
            }

            setAdding({
                after: row.id,
                parent: node.ref,
                depth: node.depth + 1,
                label: `Add under ${node.title}`,
                project: node.project,
            });
            return;
        }

        const parentRef = parentOf(node);
        const parentTitle = parentRef === undefined ? undefined : titles.get(parentRef);
        setAdding({
            after: row.id,
            parent: parentRef,
            depth: node.depth,
            label: parentTitle === undefined ? "Add an item beside it" : `Add under ${parentTitle}`,
            project: node.project,
        });
    }

    const submitAdd = (title: string, type: ItemType, onFailed: () => void): void => {
        const parent = adding?.parent;
        const target = adding?.project ?? project;
        setWriteError(undefined);
        add.mutate(
            { params: parent === undefined ? { title, type } : { title, type, parent }, call: { project: target } },
            {
                onError: (error) => {
                    setWriteError(error);
                    onFailed();
                },
                onSuccess: (reply) => {
                    const made = (reply.data as { items?: { id?: string }[] } | undefined)?.items?.[0]?.id;
                    pendingFocus.current = made;
                },
            }
        );
    };

    /** A verb of a row's hover menu (M1-27). */
    const rowVerb = (item: GridItem, verb: RowVerb): void => {
        const { node } = item;
        const at = itemAt(entries, (other) => other.key === node.key);

        if (verb === "add-child" || verb === "add-below") {
            if (at >= 0) {
                setFocus(at);
                const row = entries[at];

                if (row?.kind === "row") {
                    startAddAt(row.row, verb === "add-child");
                }
            }

            return;
        }

        if (verb === "add-more") {
            openCreate({ project: node.project, parent: node.ref });
            return;
        }

        if (verb === "move") {
            setMoving(item);
            return;
        }

        if (verb === "set-state" || verb === "set-worker") {
            setAsking({ menu: verb, ref: node.ref });
            return;
        }

        if (verb === "copy-link") {
            void navigator.clipboard
                .writeText(`${window.location.origin}/item/${encodeURIComponent(node.ref)}`)
                .then(() => toast(`Copied the link of ${node.ref}`))
                .catch((error: unknown) => setWriteError(error));
            return;
        }

        if (verb === "unsnooze") {
            setWriteError(undefined);
            unsnooze.mutate(
                { params: { ref: node.ref }, call: { project: node.project } },
                { onError: (error) => setWriteError(error) }
            );
            return;
        }

        const type = verb.slice("type:".length);
        setWriteError(undefined);
        edit.mutate(
            {
                params: { ref: node.ref, type: type as ItemType },
                call: { project: node.project },
                optimistic: (current) => patchOutline(current, [node.ref], { type: type as ItemType }),
            },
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
                call: { project: item.node.project },
                optimistic: (current) => patchOutline(current, [item.node.ref], { title: words }),
            },
            { onError: (error) => setWriteError(error) }
        );
    };

    const moveTo = (item: GridItem, parent: string | null): void => {
        setMoving(undefined);
        setWriteError(undefined);

        if (allProjects) {
            // The page across projects has no one project to bind a move to: the edit carries the row's own.
            edit.mutate(
                { params: { ref: item.node.ref, parent }, call: { project: item.node.project } },
                { onError: (error) => setWriteError(error) }
            );
            return;
        }

        move.mutate({ ref: item.node.ref, parent }, { onError: (error) => setWriteError(error) });
    };

    // The row of an item this grid just added takes the cursor, in view, once the read holds it.
    useEffect(() => {
        const ref = pendingFocus.current;

        if (ref === undefined) {
            return;
        }

        const at = itemAt(entries, (node) => node.ref === ref);

        if (at >= 0) {
            pendingFocus.current = undefined;
            const row = entries[at];

            // The add row stays open below the item just made, for the next one (W1-10); else the new row takes the
            // cursor.
            if (adding !== undefined && row.kind === "row") {
                setAdding({ ...adding, after: row.row.id, depth: row.row.original.node.depth });
            } else {
                setFocus(at);
            }
        }
    }, [entries]);

    // An item made through any surface (the create panel, the add row) takes the cursor, which scrolls it into the
    // window: the panel cannot find a row that the window has not drawn.
    const [addedRef, setAddedRef] = useState<string>();
    useEffect(
        () =>
            onWorkCall((call) => {
                if (call.ok && call.write && call.method === "add") {
                    setAddedRef(call.refs.at(-1));
                }
            }),
        []
    );
    useEffect(() => {
        if (addedRef === undefined) {
            return;
        }

        // A filter can keep the new item out of the read: stop looking, so a later read does not move the cursor.
        const giveUp = window.setTimeout(() => setAddedRef(undefined), 10_000);
        return () => window.clearTimeout(giveUp);
    }, [addedRef]);
    useEffect(() => {
        if (addedRef === undefined || adding !== undefined) {
            return;
        }

        const made = nodes.find((node) => node.ref === addedRef);

        if (made === undefined) {
            return;
        }

        const at = itemAt(entries, (node) => node.key === made.key);

        if (at >= 0) {
            setAddedRef(undefined);
            setFocus(at);
            return;
        }

        // It sits under a folded group or row: open the ones above it, and the next draw finds it.
        if (mode === "list") {
            const above = groupsAbove(table.getSortedRowModel().rows, made.key) ?? [];

            if (groupsOpen !== true && above.some((id) => groupsOpen[id] !== true)) {
                setGroupsOpen({ ...groupsOpen, ...Object.fromEntries(above.map((id) => [id, true])) });
            }

            return;
        }

        const steps = made.key.split(">");
        const shut = steps.slice(1).map((_, depth) => steps.slice(0, depth + 1).join(">"));

        if (shut.length > 0) {
            const open = Object.fromEntries(shut.map((key) => [key, true]));

            if (shut.some((key) => overrides[key] !== true)) {
                setOverrides({ ...overrides, ...open });
            }
        }
    }, [addedRef, adding, entries, nodes, mode, overrides, setOverrides, groupsOpen, table]);

    // The rows are memoized, so they get one object of actions that always calls the latest handlers.
    const latest = useRef({
        pickRow,
        finishEdit,
        openRow,
        rowVerb,
        dive: (ref: string) => onSearchChange({ under: ref }),
    });
    latest.current = { pickRow, finishEdit, openRow, rowVerb, dive: (ref: string) => onSearchChange({ under: ref }) };
    const actions = useMemo(
        () => ({
            pick: (item: GridItem, event: ReactMouseEvent<HTMLElement>) => latest.current.pickRow(item, event),
            editDone: (item: GridItem, title: string | undefined) => latest.current.finishEdit(item, title),
            open: (ref: string) => latest.current.openRow(ref),
            dive: (ref: string) => latest.current.dive(ref),
            verb: (item: GridItem, verb: RowVerb) => latest.current.rowVerb(item, verb),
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
        { enabled: editing === undefined && adding === undefined && moving === undefined && asking === undefined }
    );

    /** A key pressed in the grid or with nothing focused, not one pressed in a panel beside it. */
    function pressedHere(target: EventTarget | null): boolean {
        return !(target instanceof Node) || target === document.body || rootRef.current?.contains(target) === true;
    }

    /** Alt and an arrow: the focused row one place up or down among its siblings, as a drop beside them would put it. */
    function orderStep(step: -1 | 1, event: KeyboardEvent): void {
        const row = focusedRow();

        // The detail's list of children answers the same keys on its own handles.
        if (mode !== "tree" || allProjects || row === undefined || row.getIsGrouped() || !pressedHere(event.target)) {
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

    // What a screen reader hears of a drag: the moved item and where it lands by title, never the row's key path.
    // The rows are no droppables, so the place is the row and zone under the pointer, kept here by the handlers.
    const landing = useRef<"top" | { key: string; zone: DropZone } | undefined>(undefined);
    const dragNames = useMemo<DragNames>(
        () => ({
            item: (id) => rowByKey.get(String(id))?.original.node.title,
            place: () => {
                const at = landing.current;

                if (at === undefined) {
                    return null;
                }

                if (at === "top") {
                    return "at the top level";
                }

                const title = rowByKey.get(at.key)?.original.node.title;

                if (title === undefined) {
                    return null;
                }

                return at.zone === "into" ? `into "${title}"` : `${at.zone} "${title}"`;
            },
        }),
        [rowByKey]
    );
    const dragWords = useDropWords(dragNames);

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
        landing.current = at;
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
        // The words of the end name a place only when the drop moves the item there.
        landing.current = undefined;
        setDrag(undefined);
        const from = rowByKey.get(String(event.active.id));

        if (from === undefined || at === undefined) {
            return;
        }

        if (at === "top") {
            if (from.original.node.via !== "root") {
                landing.current = at;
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

        landing.current = at;

        if (at.zone === "into" && mode === "tree") {
            // The new child shows at once: the row it went into opens, as if the person had opened it.
            setOverrides({ ...overrides, [onto.id]: true });
        }

        setWriteError(undefined);
        move.mutate(wanted, { onError: (error) => setWriteError(error) });
    };

    // Only a first read that failed shows the failure alone; a failed read again keeps the rows of the last one (Y-01).
    if (outline.data === undefined) {
        return outline.isError ? (
            <ReadError what="The items" error={outline.error} onRetry={() => void outline.refetch()} />
        ) : (
            <LoadingRows />
        );
    }

    const someTicked = orderedRefs.some((ref) => selected.has(ref));
    const allTicked = orderedRefs.length > 0 && orderedRefs.every((ref) => selected.has(ref));
    const dragging = drag === undefined ? undefined : rowByKey.get(drag.key)?.original.node;
    const pageName = allProjects ? "every project" : project;

    // The toolbar's actions read the newest grid through this ref, so the toolbar can skip a draw (W1-63).
    toolbarLatest.current = {
        onExpandAll: () => table.toggleAllRowsExpanded(true),
        onCollapseAll: () => table.toggleAllRowsExpanded(false),
        onGroupChange: (first, second) => {
            onSearchChange({ group: first, thenBy: second });
            writeSettings(
                { groupBy: [first, second].filter((name): name is WorkGroup => name !== undefined) },
                allProjects ? "project" : "global"
            );
        },
        onClearSort: () => onSearchChange({ sort: settings.sort.length > 0 ? "manual" : undefined }),
        onHideContainersChange: (hide) => writeSettings({ hideContainers: hide }, allProjects ? "project" : "global"),
        onListPathChange: (show) => writeSettings({ listPath: show }, allProjects ? "project" : "global"),
        onColumnsChange: saveColumns,
        onTimeTextChange: (text) =>
            writeSettings({ time: { ...settings.time, text } }, allProjects ? "project" : "global"),
        // "Add an item" follows the same setting as C does.
        onAdd: () => {
            if (allProjects || settings.createWith === "panel") {
                openCreate(allProjects ? {} : { project });
                return;
            }

            setAdding({ depth: 0, label: "Add an item at the top level" });
        },
        onProjectsChange: (picked) => onSearchChange({ projects: picked }),
    };

    return (
        <GridContext.Provider value={context}>
            <RowFactsContext.Provider value={rowFacts}>
                <div
                    ref={rootRef}
                    className={cn("flex h-full min-h-0 flex-col", CELL_FIT, styles.grid)}
                    style={{ [REF_WIDTH]: `${refPx}px`, ...widthVars } as CSSProperties}
                >
                    <GridToolbar
                        mode={mode}
                        share={
                            <ViewShareMenu
                                nodes={
                                    mode === "tree"
                                        ? nodes
                                        : itemRows(table.getSortedRowModel().rows).map((row) => row.original.node)
                                }
                                columns={states.filter((state) => state.visible).map((state) => state.id)}
                                titles={titles}
                                scope={allProjects ? "all-projects" : project}
                            />
                        }
                        count={mode === "tree" ? nodes.filter((node) => node.match).length : items.length}
                        total={total}
                        totalCut={whole.data?.truncated === true}
                        truncated={outline.data.truncated}
                        group={group}
                        then={then}
                        sorting={sorting}
                        states={states}
                        hideContainers={settings.hideContainers}
                        listPath={settings.listPath}
                        timeText={settings.time.text}
                        projects={
                            allProjects
                                ? {
                                      all: projectNames.data ?? [],
                                      picked: search.projects ?? [],
                                      onChange: toolbar.onProjectsChange,
                                  }
                                : undefined
                        }
                        {...toolbar}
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
                    {outline.error !== null && (
                        <ReadError
                            what="The items"
                            error={outline.error}
                            onRetry={() => void outline.refetch()}
                            kept
                            className="flex-none border-b border-[var(--work-hairline)]"
                        />
                    )}
                    {entries.length === 0 ? (
                        <GridEmpty
                            project={project}
                            allProjects={allProjects}
                            pageName={pageName}
                            search={search}
                            snoozedHidden={snoozedHidden}
                            snoozedCut={snoozedCut}
                            onSearchChange={onSearchChange}
                        />
                    ) : (
                        <DndContext
                            sensors={sensors}
                            accessibility={{ announcements: dragWords.announcements }}
                            onDragStart={(event) => {
                                landing.current = undefined;
                                setDrag({ key: String(event.active.id) });
                            }}
                            onDragMove={onDragMove}
                            onDragEnd={onDragEnd}
                            onDragCancel={() => {
                                landing.current = undefined;
                                setDrag(undefined);
                            }}
                        >
                            <div
                                ref={scrollerRef}
                                onScroll={onScroll}
                                className={cn(
                                    "min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-12 [scrollbar-gutter:stable]",
                                    styles.scroller
                                )}
                            >
                                <div className="min-w-0 px-[var(--work-pad-x)]">
                                    {/* One table owns the head row and the item rows. */}
                                    <div
                                        role="table"
                                        aria-label={mode === "tree" ? `Tree of ${pageName}` : `Items of ${pageName}`}
                                    >
                                        {/* Only the list sorts, so only it has heads; in the tree the sticky place holds the drop zone. */}
                                        <div className="sticky top-0 z-20 bg-background">
                                            {mode === "list" && (
                                                <GridHead
                                                    columns={columns}
                                                    sorting={sorting}
                                                    onSort={(name, more) =>
                                                        onSearchChange({
                                                            sort:
                                                                nextSort(sortText, name, more) ??
                                                                (settings.sort.length > 0 ? "manual" : undefined),
                                                        })
                                                    }
                                                    widthOf={widthOf}
                                                    onResize={resize}
                                                    onMove={(name, before) =>
                                                        saveColumns(withMoved(states, name, before))
                                                    }
                                                    select={{
                                                        checked: allTicked,
                                                        indeterminate: someTicked && !allTicked,
                                                        onChange: (checked) =>
                                                            selection.replace(checked ? orderedRefs : []),
                                                        label: "Select every row",
                                                    }}
                                                />
                                            )}
                                            {/* Over the rows' top, so they do not move when a drag starts. */}
                                            {drag !== undefined && mode === "tree" && (
                                                <div className="relative h-0" aria-hidden="true">
                                                    {/* A pill, so the first row still takes a drop on both sides of it. Opaque: the active
                                                        zone's wash is see-through. */}
                                                    <div className="absolute start-1/2 top-0 h-7 w-65 -translate-x-1/2 rounded-full bg-background">
                                                        <TopZone active={drag.over === "top"} />
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                        <div ref={virtual.containerRef}>
                                            <div
                                                className="relative flex min-w-0 flex-col"
                                                data-selecting={selected.size > 0 || undefined}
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
                                                                draftScope={`add:${adding?.project ?? (project === "" ? "all" : project)}`}
                                                                onSubmit={submitAdd}
                                                                onCancel={() => setAdding(undefined)}
                                                                place={adding?.after}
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
                                                                over !== undefined &&
                                                                over !== "top" &&
                                                                over.key === row.id
                                                                    ? over.zone
                                                                    : undefined
                                                            }
                                                            canDrag={
                                                                mode === "tree" &&
                                                                !allProjects &&
                                                                node.via !== "member" &&
                                                                !isProjectNode(node)
                                                            }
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
                                                            onVerb={actions.verb}
                                                        />
                                                    );
                                                })}
                                                {virtual.paddingBottom > 0 && (
                                                    <div aria-hidden="true" style={{ height: virtual.paddingBottom }} />
                                                )}
                                            </div>
                                        </div>
                                    </div>
                                    {outline.data.truncated && (
                                        <p className="work-note">
                                            The read stops at its limit. Narrow the filter to see the rest.
                                        </p>
                                    )}
                                    {snoozedHidden > 0 && (
                                        <p
                                            className="m-0 flex items-center gap-1 px-[var(--work-pad-x)] py-3 text-[0.8125rem] text-muted-foreground"
                                            data-snoozed-hidden={snoozedHidden}
                                        >
                                            {snoozedWords(snoozedHidden, snoozedCut)}{" "}
                                            <button
                                                type="button"
                                                className="work-link"
                                                onClick={() => onSearchChange({ snoozed: "show" })}
                                            >
                                                Show them
                                            </button>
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
                    {asking?.menu === "set-state" && (
                        <StateMenu key={asking.ref} refs={[asking.ref]} onDone={() => setAsking(undefined)} />
                    )}
                    {asking?.menu === "set-worker" && (
                        <WorkerMenu key={asking.ref} refs={[asking.ref]} onDone={() => setAsking(undefined)} />
                    )}
                </div>
            </RowFactsContext.Provider>
        </GridContext.Provider>
    );
}
