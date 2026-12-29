/**
 * The grid's own bar under the view switch: open or fold the whole tree, group the list on one or two levels, the
 * sort it holds (with a way back to the manual order), what the list shows, the projects of the page across projects,
 * the row count, and the columns menu (show, hide, order and widths; kept in the settings).
 */
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { GlanceSwitch } from "@app/work/ui/features/blocks/ProjectGlance";
import { COLUMN_DETAIL, COLUMN_LABEL, movableColumns } from "@app/work/ui/features/grid/columns";
import {
    type ColumnState,
    FIXED_COLUMNS,
    itemCountWords,
    type SortKey,
    sortWords,
    withStep,
    withVisible,
    withWidth,
} from "@app/work/ui/features/grid/rows";
import { WORK_GROUPS, type WorkGroup } from "@app/work/ui/lib/search";
import { isTimeText, TIME_TEXT_LABEL, TIME_TEXTS, type TimeText } from "@app/work/ui/lib/time-tone";
import { SafeJSON } from "@genesiscz/utils/json";
import SegmentedControl from "@genesiscz/utils/ui/arc/segmented-control/segmented-control";
import { Checkbox } from "@genesiscz/utils/ui/components/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@genesiscz/utils/ui/components/select";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { Button } from "@ui/arc/button/button";
import {
    ArrowDown,
    ArrowUp,
    ChevronsDownUp,
    ChevronsUpDown,
    Columns3,
    FolderKanban,
    SlidersHorizontal,
    X,
} from "lucide-react";
import { isValidElement, memo, type ReactNode, useCallback, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";

/**
 * The one toolbar of a workspace (D27). The filter bar draws the places; the grid's and the board's own controls
 * portal into them, so each view keeps its own state and the page has one row instead of two.
 */
export type ToolbarSlotName = "count" | "display";

const slotNodes = new Map<ToolbarSlotName, HTMLElement>();
const slotListeners = new Set<() => void>();

function subscribeSlots(listener: () => void): () => void {
    slotListeners.add(listener);
    return () => slotListeners.delete(listener);
}

export function ToolbarSlot({ name, className }: { name: ToolbarSlotName; className?: string }) {
    const attach = useCallback(
        (node: HTMLDivElement | null) => {
            if (node === null) {
                slotNodes.delete(name);
            } else {
                slotNodes.set(name, node);
            }

            for (const listener of slotListeners) {
                listener();
            }
        },
        [name]
    );

    return <div ref={attach} className={className} data-toolbar-slot={name} />;
}

/** The place in the toolbar, or null on a page with no filter bar: the controls then draw their own row. */
export function useToolbarSlot(name: ToolbarSlotName): HTMLElement | null {
    return useSyncExternalStore(
        subscribeSlots,
        () => slotNodes.get(name) ?? null,
        () => null
    );
}

/** A view's controls, in the toolbar when there is one, else in a row of their own. */
export function InToolbar({ count, display }: { count: ReactNode; display: ReactNode }) {
    const countSlot = useToolbarSlot("count");
    const displaySlot = useToolbarSlot("display");

    if (countSlot === null || displaySlot === null) {
        return (
            <div className="flex min-h-9 flex-none flex-wrap items-center gap-1 px-[var(--work-pad-x)]">
                {count}
                <span className="ml-auto">{display}</span>
            </div>
        );
    }

    return (
        <>
            {createPortal(count, countSlot)}
            {createPortal(display, displaySlot)}
        </>
    );
}

export const GROUP_LABEL: Record<WorkGroup, string> = {
    state: "State",
    type: "Type",
    severity: "Severity",
    worker: "Worker",
    parent: "Parent",
    project: "Project",
    tag: "First tag",
    due: "Due day",
    updated: "Last change",
    estimate: "Estimate",
};

/** The select's value for "no group": a Radix select item cannot have an empty value. */
const NO_GROUP = "none";

export interface GridToolbarProps {
    mode: "tree" | "list";
    count: number;
    /** How many the view holds with no filter; undefined while none is on. */
    total?: number;
    /** The read behind `total` stopped at its limit, so the total is a lower bound. */
    totalCut: boolean;
    truncated: boolean;
    group: WorkGroup | undefined;
    then: WorkGroup | undefined;
    sorting: readonly SortKey[];
    states: readonly ColumnState[];
    hideContainers: boolean;
    /** The list shows each row's parents after its title. */
    listPath: boolean;
    /** The page across projects: every project, and the ones the URL keeps. */
    projects?: { all: readonly string[]; picked: readonly string[]; onChange: (picked: string[]) => void };
    onExpandAll: () => void;
    onCollapseAll: () => void;
    onGroupChange: (group: WorkGroup | undefined, then: WorkGroup | undefined) => void;
    onClearSort: () => void;
    onHideContainersChange: (hide: boolean) => void;
    onListPathChange: (show: boolean) => void;
    onColumnsChange: (states: ColumnState[]) => void;
    /** How the time columns read: as fits, relative, or as dates (the time settings). */
    timeText: TimeText;
    onTimeTextChange: (text: TimeText) => void;
    onAdd: () => void;
    /** The copy and export menu of the rows on screen. */
    share?: ReactNode;
}

/** Every column with its checkbox and its arrows, and a way back to the default widths. The menu and Settings use it. */
export function ColumnList({
    states,
    onChange,
}: {
    states: readonly ColumnState[];
    onChange: (next: ColumnState[]) => void;
}) {
    const shown = states.filter((column) => column.visible).map((column) => column.id);
    const sized = states.some((column) => column.width !== undefined);
    // The other columns stand in fixed places, so an arrow on them would change nothing on screen.
    const movable = movableColumns(shown);

    return (
        <>
            <ul className="flex max-h-[60vh] flex-col overflow-y-auto">
                {states.map((column) => {
                    const name = column.id;
                    const at = movable.indexOf(name);
                    const id = `grid-column-${name}`;

                    return (
                        <li
                            key={name}
                            className="flex items-center gap-2 rounded-sm px-2 py-1 hover:bg-[var(--work-wash)]"
                            title={COLUMN_DETAIL[name]}
                        >
                            <Checkbox
                                id={id}
                                checked={column.visible}
                                disabled={FIXED_COLUMNS.includes(name)}
                                onCheckedChange={(checked) => onChange(withVisible(states, name, checked === true))}
                            />
                            <label htmlFor={id} className="flex-1 text-sm">
                                {COLUMN_LABEL[name]}
                                {column.width !== undefined && (
                                    <span className="ms-1.5 text-xs text-muted-foreground">{column.width} px</span>
                                )}
                            </label>
                            {at >= 0 && (
                                <>
                                    <button
                                        type="button"
                                        className="relative rounded-sm p-0.5 text-muted-foreground after:absolute after:-inset-0.5 after:content-[''] hover:text-foreground disabled:opacity-30"
                                        aria-label={`Move ${COLUMN_LABEL[name]} earlier`}
                                        disabled={at <= 0}
                                        onClick={() => onChange(withStep(states, name, -1, movable))}
                                    >
                                        <ArrowUp className="size-3.5" />
                                    </button>
                                    <button
                                        type="button"
                                        className="relative rounded-sm p-0.5 text-muted-foreground after:absolute after:-inset-0.5 after:content-[''] hover:text-foreground disabled:opacity-30"
                                        aria-label={`Move ${COLUMN_LABEL[name]} later`}
                                        disabled={at === movable.length - 1}
                                        onClick={() => onChange(withStep(states, name, 1, movable))}
                                    >
                                        <ArrowDown className="size-3.5" />
                                    </button>
                                </>
                            )}
                        </li>
                    );
                })}
            </ul>
            {sized && (
                <button
                    type="button"
                    className="work-link w-full px-2 py-1.5 text-left text-xs"
                    onClick={() =>
                        onChange(states.reduce((next, column) => withWidth(next, column.id, undefined), [...states]))
                    }
                >
                    Take the default widths back
                </button>
            )}
        </>
    );
}

/** The words that say how columns are ordered, the same in the menu and in Settings (W1-65). */
export const COLUMN_ORDER_HELP =
    "Drag a column head to another place, or use the arrows. Drag a head's right edge to change its width; a double click takes the default back. Type, ref and title keep the first places.";

function ColumnsMenu({
    states,
    onChange,
    timeText,
    onTimeTextChange,
}: {
    states: readonly ColumnState[];
    onChange: (next: ColumnState[]) => void;
    timeText: TimeText;
    onTimeTextChange: (text: TimeText) => void;
}) {
    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button variant="ghost" size="sm" aria-label="Columns">
                    <Columns3 className="size-3.5" />
                    Columns
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 p-1">
                <p className="px-2 py-1 text-xs text-muted-foreground">{COLUMN_ORDER_HELP}</p>
                <ColumnList states={states} onChange={onChange} />
                <div
                    className="mt-1 flex items-center justify-between gap-2 border-t border-[var(--work-hairline)] px-2 pt-2 pb-1"
                    title="As fits: a due or start day reads as a date, a moment as relative. Settings, under Times, holds the colours."
                >
                    <span className="text-xs text-muted-foreground">Times</span>
                    <SegmentedControl
                        label="How times read"
                        options={TIME_TEXTS.map((text) => ({ value: text, label: TIME_TEXT_LABEL[text] }))}
                        value={timeText}
                        onValueChange={(next) => {
                            if (isTimeText(next)) {
                                onTimeTextChange(next);
                            }
                        }}
                    />
                </div>
            </PopoverContent>
        </Popover>
    );
}

function GroupSelect({
    label,
    value,
    exclude,
    disabled = false,
    onChange,
}: {
    label: string;
    value: WorkGroup | undefined;
    exclude?: WorkGroup;
    disabled?: boolean;
    onChange: (group: WorkGroup | undefined) => void;
}) {
    return (
        <Select
            value={value ?? NO_GROUP}
            disabled={disabled}
            onValueChange={(next) => onChange(WORK_GROUPS.find((name) => name === next))}
        >
            <SelectTrigger className="h-7 w-auto gap-1 text-xs hover:bg-[var(--work-wash)]" aria-label={label}>
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                <SelectItem value={NO_GROUP}>{label === "Group" ? "No groups" : "No second level"}</SelectItem>
                {WORK_GROUPS.filter((name) => name !== exclude).map((name) => (
                    <SelectItem key={name} value={name}>
                        {label === "Group" ? "Group by" : "Then by"} {GROUP_LABEL[name].toLowerCase()}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}

function ProjectsMenu({ all, picked, onChange }: NonNullable<GridToolbarProps["projects"]>) {
    const label = picked.length === 0 ? "Every project" : picked.length === 1 ? picked[0] : `${picked.length} projects`;

    return (
        <Popover>
            <PopoverTrigger asChild>
                <Button variant="ghost" size="sm" aria-label={`Projects: ${label}`}>
                    {picked.length === 1 ? (
                        <LabelIcon kind="project" value={picked[0]} className="size-3.5" />
                    ) : (
                        <FolderKanban className="size-3.5" />
                    )}
                    {label}
                </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-60 p-1">
                <p className="px-2 py-1 text-xs text-muted-foreground">
                    The projects this page shows. None picked shows every one.
                </p>
                <ul className="flex max-h-[50vh] flex-col overflow-y-auto">
                    {all.map((name) => {
                        const id = `grid-project-${name}`;
                        return (
                            <li
                                key={name}
                                className="flex items-center gap-2 rounded-sm px-2 py-1 hover:bg-[var(--work-wash)]"
                            >
                                <Checkbox
                                    id={id}
                                    checked={picked.includes(name)}
                                    onCheckedChange={(checked) =>
                                        onChange(
                                            checked === true
                                                ? [...picked, name]
                                                : picked.filter((other) => other !== name)
                                        )
                                    }
                                />
                                <LabelIcon kind="project" value={name} />
                                <label htmlFor={id} className="flex-1 truncate text-sm" title={name}>
                                    {name}
                                </label>
                            </li>
                        );
                    })}
                </ul>
                {picked.length > 0 && (
                    <button
                        type="button"
                        className="work-link w-full px-2 py-1.5 text-left text-xs"
                        onClick={() => onChange([])}
                    >
                        Show every project
                    </button>
                )}
            </PopoverContent>
        </Popover>
    );
}

function sameItems(a: readonly unknown[], b: readonly unknown[]): boolean {
    return a === b || (a.length === b.length && a.every((value, index) => value === b[index]));
}

function shareProps(node: ReactNode): Record<string, unknown> | undefined {
    return isValidElement<Record<string, unknown>>(node) ? node.props : undefined;
}

function listProp(props: Record<string, unknown> | undefined, key: string): readonly unknown[] {
    const value = props?.[key];
    return Array.isArray(value) ? value : [];
}

/**
 * The toolbar draws again only when what it shows changes (W1-63): the grid passes stable action wrappers, the share
 * menu compares the rows it exports item by item, and the sort and column lists compare by value.
 */
function sameToolbar(prev: GridToolbarProps, next: GridToolbarProps): boolean {
    const a = shareProps(prev.share);
    const b = shareProps(next.share);
    const sameShare =
        prev.share === next.share ||
        (a !== undefined &&
            b !== undefined &&
            a.scope === b.scope &&
            sameItems(listProp(a, "nodes"), listProp(b, "nodes")) &&
            sameItems(listProp(a, "columns"), listProp(b, "columns")));

    return (
        sameShare &&
        prev.mode === next.mode &&
        prev.count === next.count &&
        prev.total === next.total &&
        prev.totalCut === next.totalCut &&
        prev.truncated === next.truncated &&
        prev.group === next.group &&
        prev.then === next.then &&
        prev.hideContainers === next.hideContainers &&
        prev.listPath === next.listPath &&
        prev.timeText === next.timeText &&
        SafeJSON.stringify(prev.sorting) === SafeJSON.stringify(next.sorting) &&
        SafeJSON.stringify(prev.states) === SafeJSON.stringify(next.states) &&
        (prev.projects === undefined) === (next.projects === undefined) &&
        sameItems(prev.projects?.all ?? [], next.projects?.all ?? []) &&
        sameItems(prev.projects?.picked ?? [], next.projects?.picked ?? []) &&
        prev.onExpandAll === next.onExpandAll &&
        prev.onCollapseAll === next.onCollapseAll &&
        prev.onGroupChange === next.onGroupChange &&
        prev.onClearSort === next.onClearSort &&
        prev.onHideContainersChange === next.onHideContainersChange &&
        prev.onListPathChange === next.onListPathChange &&
        prev.onColumnsChange === next.onColumnsChange &&
        prev.onTimeTextChange === next.onTimeTextChange &&
        prev.onAdd === next.onAdd &&
        prev.projects?.onChange === next.projects?.onChange
    );
}

export const GridToolbar = memo(GridToolbarView, sameToolbar);

function GridToolbarView({
    mode,
    count,
    total,
    totalCut,
    truncated,
    group,
    then,
    sorting,
    states,
    hideContainers,
    listPath,
    projects,
    onExpandAll,
    onCollapseAll,
    onGroupChange,
    onClearSort,
    onHideContainersChange,
    onListPathChange,
    onColumnsChange,
    timeText,
    onTimeTextChange,
    onAdd,
    share,
}: GridToolbarProps) {
    const sortText = sorting.map((key) => `${COLUMN_LABEL[key.id]} ${sortWords(key.id, key.desc)}`).join(", then ");
    const [open, setOpen] = useState(false);
    /** "Add an item" opens a row that takes the focus, so the closing menu must not take it back. */
    const [adding, setAdding] = useState(false);

    return (
        <InToolbar
            count={
                <>
                    {projects !== undefined && <ProjectsMenu {...projects} />}
                    {mode === "list" && sorting.length > 0 && (
                        <span className="work-count inline-flex items-center gap-1 rounded-sm px-2" aria-live="polite">
                            Sorted by {sortText}
                            <button
                                type="button"
                                className="rounded-sm p-0.5 hover:bg-[var(--work-wash)] hover:text-foreground"
                                aria-label="Back to the manual order"
                                title="Back to the manual order"
                                onClick={onClearSort}
                            >
                                <X className="size-3" />
                            </button>
                        </span>
                    )}
                    <span className="work-count px-2" aria-live="polite">
                        {itemCountWords(count, total, totalCut)}
                        {truncated ? ", cut at the read limit" : ""}
                    </span>
                </>
            }
            display={
                <Popover
                    open={open}
                    onOpenChange={(next) => {
                        setOpen(next);

                        if (next) {
                            setAdding(false);
                        }
                    }}
                >
                    <PopoverTrigger asChild>
                        <Button variant="ghost" size="sm" aria-label="Display">
                            <SlidersHorizontal className="size-3.5" />
                            Display
                        </Button>
                    </PopoverTrigger>
                    <PopoverContent
                        align="end"
                        className="flex w-80 flex-col gap-3 p-3"
                        onCloseAutoFocus={(event) => {
                            if (adding) {
                                event.preventDefault();
                            }
                        }}
                    >
                        {mode === "tree" ? (
                            <div className="flex flex-wrap gap-1">
                                <Button variant="ghost" size="sm" onClick={onExpandAll}>
                                    <ChevronsUpDown className="size-3.5" />
                                    Expand all
                                </Button>
                                <Button variant="ghost" size="sm" onClick={onCollapseAll}>
                                    <ChevronsDownUp className="size-3.5" />
                                    Collapse all
                                </Button>
                            </div>
                        ) : (
                            <>
                                <div className="flex flex-wrap items-center gap-1">
                                    <GroupSelect
                                        label="Group"
                                        value={group}
                                        onChange={(next) =>
                                            onGroupChange(next, next === undefined || next === then ? undefined : then)
                                        }
                                    />
                                    {group !== undefined && (
                                        <GroupSelect
                                            label="Then"
                                            value={then}
                                            exclude={group}
                                            onChange={(next) => onGroupChange(group, next)}
                                        />
                                    )}
                                    {sorting.length === 0 && (
                                        <span
                                            className="work-count px-2"
                                            title="Click a column head to sort; Shift-click adds a second key."
                                        >
                                            Manual order
                                        </span>
                                    )}
                                </div>
                                <label className="flex items-start gap-3 text-sm">
                                    <span className="flex-1">
                                        <span className="block font-medium">Work items only</span>
                                        <span className="block text-xs text-muted-foreground">
                                            Hide epics, features and handoffs, so the list holds what someone can pick
                                            up.
                                        </span>
                                    </span>
                                    <Switch
                                        aria-label="Work items only"
                                        checked={hideContainers}
                                        onCheckedChange={onHideContainersChange}
                                    />
                                </label>
                                <label className="flex items-start gap-3 text-sm">
                                    <span className="flex-1">
                                        <span className="block font-medium">Where each row hangs</span>
                                        <span className="block text-xs text-muted-foreground">
                                            The parents' titles after each title, so rows with the same title differ.
                                        </span>
                                    </span>
                                    <Switch
                                        aria-label="Where each row hangs"
                                        checked={listPath}
                                        onCheckedChange={onListPathChange}
                                    />
                                </label>
                            </>
                        )}
                        {projects === undefined && <GlanceSwitch />}
                        <div className="flex flex-wrap items-center gap-1 border-t border-[var(--work-hairline)] pt-2">
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                    setAdding(true);
                                    setOpen(false);
                                    onAdd();
                                }}
                            >
                                Add an item
                            </Button>
                            {share}
                            <ColumnsMenu
                                states={states}
                                onChange={onColumnsChange}
                                timeText={timeText}
                                onTimeTextChange={onTimeTextChange}
                            />
                        </div>
                    </PopoverContent>
                </Popover>
            }
        />
    );
}
