/**
 * The rows of the grid on the kit's row face: an item row (drag, drop, tick, inline title edit), the quick add row
 * and a group head of the list. Each one carries `data-index`, so the window measures its real height.
 */
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import {
    COLUMN_LABEL,
    type GridFeatures,
    gridColumnOf,
    kitCellOf,
    PARENT_COLUMN,
    TypeGlyph,
} from "@app/work/ui/features/grid/columns";
import { type DropZone, type GridItem, refLabel, type Tick } from "@app/work/ui/features/grid/rows";
import { severityFace, stateFace, typeFace } from "@app/work/ui/lib/vocab";
import { useDraggable } from "@dnd-kit/core";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@genesiscz/utils/ui/components/dropdown-menu";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_TYPES, type ItemType } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { flexRender, type Row } from "@tanstack/react-table";
import { type TaskColumn, TaskRow } from "@ui/vitrinka/domain/task-row";
import { ChevronRight } from "lucide-react";
import {
    type KeyboardEvent,
    type MouseEvent,
    memo,
    type ReactNode,
    useCallback,
    useLayoutEffect,
    useRef,
    useState,
} from "react";

/** How far one level of the tree steps the title in. */
const INDENT_REM = 1;

/** The kit's title face, on our own control: the title shares its slot with the tree's caret. */
const TITLE_CLASS =
    "pm-row-btn kit-task-name min-w-0 truncate rounded-[var(--r-check)] text-left [font:var(--t-ui)] font-medium no-underline outline-none focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-vk-accent";

const DROP_CLASS: Record<DropZone, string> = {
    before: "shadow-[inset_0_2px_0_0_var(--primary)]",
    after: "shadow-[inset_0_-2px_0_0_var(--primary)]",
    into: "bg-[var(--work-wash-strong)] shadow-[inset_0_0_0_1px_var(--primary)]",
};

const CARET_CLASS =
    "flex size-4 shrink-0 items-center justify-center rounded-sm text-vk-muted-foreground hover:bg-[var(--work-wash-strong)] hover:text-vk-foreground";

export interface ItemRowProps {
    row: Row<GridFeatures, GridItem>;
    /** Read from the row by the grid: the row object stays the same when only these change, and the row is memoized. */
    expanded: boolean;
    canExpand: boolean;
    /** The shown columns, so a change of the columns paints the row again. */
    columnsKey: string;
    index: number;
    mode: "tree" | "list";
    showType: boolean;
    showRef: boolean;
    showState: boolean;
    tick: Tick;
    focused: boolean;
    /** Its detail is open beside the grid. */
    current: boolean;
    editing: boolean;
    dropZone: DropZone | undefined;
    canDrag: boolean;
    /** The outline left out the rows under it: the store has more than this read holds. */
    deeper: boolean;
    measure: (el: Element | null) => void;
    onOpen: (ref: string) => void;
    onFocusRow: (index: number) => void;
    onTick: (item: GridItem, tick: Tick) => void;
    /** A press with Shift, Cmd or Ctrl: the grid extends or toggles the selection. */
    onPick: (item: GridItem, event: MouseEvent<HTMLElement>) => void;
    onEditDone: (item: GridItem, title: string | undefined) => void;
    onDive: (ref: string) => void;
}

function TitleEditor({ title, onDone }: { title: string; onDone: (title: string | undefined) => void }) {
    const done = useRef(false);
    const finish = (next: string | undefined): void => {
        if (done.current) {
            return;
        }

        done.current = true;
        onDone(next);
    };

    return (
        <input
            aria-label="Title"
            defaultValue={title}
            // The person asked to edit this title, so the field takes the focus with its words selected.
            autoFocus
            onFocus={(event) => event.currentTarget.select()}
            onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                event.stopPropagation();

                if (event.key === "Enter") {
                    event.preventDefault();
                    finish(event.currentTarget.value);
                } else if (event.key === "Escape") {
                    event.preventDefault();
                    finish(undefined);
                }
            }}
            onBlur={(event) => finish(event.currentTarget.value)}
            className="min-w-0 flex-1 rounded-sm border border-input bg-transparent px-1 [font:var(--t-ui)] font-medium text-vk-foreground outline-none focus-visible:border-ring"
        />
    );
}

/** The ref of a row. A task under its handoff in the tree shows its slot, with the whole ref as its title. */
function RefCell({ node, mode }: { node: OutlineNode; mode: "tree" | "list" }) {
    const label = refLabel(node, mode);
    return label === node.ref ? label : <span title={node.ref}>{label}</span>;
}

export const ItemRow = memo(function ItemRow({
    row,
    expanded,
    canExpand: expandable,
    index,
    mode,
    showType,
    showRef,
    showState,
    tick,
    focused,
    current,
    editing,
    dropZone,
    canDrag,
    deeper,
    measure,
    onOpen,
    onFocusRow,
    onTick,
    onPick,
    onEditDone,
    onDive,
}: ItemRowProps) {
    const item = row.original;
    const { node } = item;
    const own = useRef<HTMLDivElement | null>(null);
    const drag = useDraggable({ id: node.key, disabled: !canDrag || editing });
    const { setNodeRef: setDragRef } = drag;
    const rowRef = useCallback(
        (el: HTMLDivElement | null) => {
            own.current = el;
            measure(el);
            setDragRef(el);
        },
        [measure, setDragRef]
    );

    // The kit's pick is a plain checkbox; a parent with part of its rows ticked shows the mixed mark.
    useLayoutEffect(() => {
        const input = own.current?.querySelector<HTMLInputElement>(".kit-lead-pick input");

        if (input !== null && input !== undefined) {
            input.indeterminate = tick === "some";
        }
    });

    const canExpand = mode === "tree" && expandable;
    const trailing: Partial<Record<TaskColumn, ReactNode>> = {};

    for (const cell of row.getVisibleCells()) {
        const kit = kitCellOf(cell.column.id);

        if (kit !== undefined) {
            trailing[kit] = flexRender(cell.column.columnDef.cell, cell.getContext());
        }
    }

    const title = editing ? (
        <TitleEditor title={node.title} onDone={(next) => onEditDone(item, next)} />
    ) : (
        <button
            type="button"
            data-task-id={node.ref}
            className={cn(TITLE_CLASS, node.match ? "text-vk-foreground" : "text-vk-muted-foreground")}
            aria-current={current ? "true" : undefined}
            onFocus={() => onFocusRow(index)}
            onClick={(event) => {
                if (!event.defaultPrevented) {
                    onFocusRow(index);
                    onOpen(node.ref);
                }
            }}
        >
            {node.title}
        </button>
    );

    const data: Record<`data-${string}`, string | number | undefined> = {
        "data-index": index,
        "data-key": node.key,
        "data-match": String(node.match),
        "data-drop": dropZone,
    };

    if (tick === "some") {
        // The kit shows the pick at rest only on a ticked row; a mixed parent must show its mark too.
        data["data-checked"] = "mixed";
    }

    return (
        <TaskRow
            task={{ key: node.ref, title: node.title, stateWord: stateFace(node.state).label }}
            lead={showState ? false : <StateGlyph state={node.state} />}
            type={showType ? <TypeGlyph type={node.type} /> : null}
            keyCell={showRef ? <RefCell node={node} mode={mode} /> : ""}
            title={
                <span
                    className="flex min-w-0 flex-1 items-center gap-1"
                    style={mode === "tree" ? { paddingInlineStart: `${node.depth * INDENT_REM}rem` } : undefined}
                >
                    {mode === "tree" &&
                        (canExpand ? (
                            <button
                                type="button"
                                className={CARET_CLASS}
                                aria-expanded={expanded}
                                aria-label={`${expanded ? "Collapse" : "Expand"} ${node.title}`}
                                onClick={row.getToggleExpandedHandler()}
                            >
                                <ChevronRight
                                    className={cn("size-3.5 transition-transform", expanded && "rotate-90")}
                                />
                            </button>
                        ) : (
                            <span aria-hidden="true" className="size-4 shrink-0" />
                        ))}
                    {title}
                    {deeper && (
                        <button
                            type="button"
                            className="work-count shrink-0 rounded-sm px-1 hover:bg-[var(--work-wash)] hover:text-foreground"
                            title="This read stops above them. Show only this item and what is under it."
                            onClick={() => onDive(node.ref)}
                        >
                            {node.children} below
                        </button>
                    )}
                </span>
            }
            cells={trailing}
            onOpen={() => onOpen(node.ref)}
            selected={current}
            focused={focused}
            checked={tick === "all"}
            select={{
                checked: tick === "all",
                onChange: () => onTick(item, tick),
                label: `Select ${node.title}`,
            }}
            className={cn(
                !node.match && "opacity-60",
                drag.isDragging && "opacity-40",
                dropZone && DROP_CLASS[dropZone]
            )}
            data={data}
            rowRef={rowRef}
            rowProps={{
                ...(canDrag && !editing ? drag.listeners : {}),
                onClickCapture: (event: MouseEvent<HTMLDivElement>) => {
                    if (event.shiftKey || event.metaKey || event.ctrlKey) {
                        event.preventDefault();
                        event.stopPropagation();
                        onPick(item, event);
                    }
                },
            }}
        />
    );
});

export interface AddRowProps {
    index: number;
    depth: number;
    mode: "tree" | "list";
    /** Where the new item goes, said in the field's name ("Add under Level 1"). */
    label: string;
    pending: boolean;
    measure: (el: Element | null) => void;
    onSubmit: (title: string, type: ItemType) => void;
    onCancel: () => void;
}

/** The quick add row: a type picker in the type slot and the title field on the title's place. */
export function AddRow({ index, depth, mode, label, pending, measure, onSubmit, onCancel }: AddRowProps) {
    const [type, setType] = useState<ItemType>("task");
    const [title, setTitle] = useState("");
    const face = typeFace(type);

    return (
        <TaskRow
            task={{ key: "", title: "" }}
            lead={false}
            keyCell=""
            type={
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <button
                            type="button"
                            aria-label={`Type ${face.label}, change it`}
                            className="flex items-center"
                        >
                            <TypeGlyph type={type} />
                        </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start">
                        {ITEM_TYPES.map((value) => (
                            <DropdownMenuItem key={value} onSelect={() => setType(value)}>
                                <TypeGlyph type={value} />
                                {typeFace(value).label}
                            </DropdownMenuItem>
                        ))}
                    </DropdownMenuContent>
                </DropdownMenu>
            }
            title={
                <form
                    className="flex min-w-0 flex-1 items-center"
                    style={
                        mode === "tree" ? { paddingInlineStart: `calc(${depth * INDENT_REM}rem + 1.25rem)` } : undefined
                    }
                    onSubmit={(event) => {
                        event.preventDefault();
                        const words = title.trim();

                        if (words.length > 0) {
                            onSubmit(words, type);
                            setTitle("");
                        }
                    }}
                >
                    <input
                        aria-label={label}
                        placeholder={`${label}. Enter adds, Escape closes.`}
                        value={title}
                        disabled={pending}
                        // The person pressed the add key or button, so the field takes the focus.
                        autoFocus
                        onChange={(event) => setTitle(event.currentTarget.value)}
                        onKeyDown={(event) => {
                            event.stopPropagation();

                            if (event.key === "Escape") {
                                event.preventDefault();
                                onCancel();
                            }
                        }}
                        onBlur={() => {
                            if (title.trim().length === 0) {
                                onCancel();
                            }
                        }}
                        className="min-w-0 flex-1 bg-transparent [font:var(--t-ui)] text-vk-foreground outline-none placeholder:text-vk-muted-foreground"
                    />
                </form>
            }
            data={{ "data-index": index, "data-add": "true" }}
            rowRef={measure}
        />
    );
}

export interface GroupRowProps {
    row: Row<GridFeatures, GridItem>;
    index: number;
    /** The parent's title by ref, for the groups of the parent column. */
    titles: ReadonlyMap<string, string>;
    measure: (el: Element | null) => void;
}

function groupLabel(columnId: string, value: unknown, titles: ReadonlyMap<string, string>): string {
    const text = typeof value === "string" ? value : "";

    switch (columnId) {
        case "state":
            return stateFace(text).label;
        case "type":
            return typeFace(text).label;
        case "severity":
            return severityFace(text === "" ? undefined : text)?.label ?? "No severity";
        case "worker":
            return text === "" ? "Nobody works on it" : text;
        case PARENT_COLUMN:
            return text === "" ? "No parent" : (titles.get(text) ?? text);
        default: {
            const name = gridColumnOf(columnId);
            return text === "" ? `No ${name === undefined ? "value" : COLUMN_LABEL[name].toLowerCase()}` : text;
        }
    }
}

/** The head of one group of the list: its name and how many rows it holds; a press folds it. */
export function GroupRow({ row, index, titles, measure }: GroupRowProps) {
    const expanded = row.getIsExpanded();
    const label = groupLabel(row.groupingColumnId ?? "", row.groupingValue, titles);

    return (
        <div
            ref={measure}
            role="row"
            data-index={index}
            className="kit-row relative -mx-2 flex min-h-[var(--row-list)] items-center gap-2 px-2"
        >
            <button
                type="button"
                className="flex min-w-0 items-center gap-2 [font:var(--t-ui)] font-medium text-vk-foreground"
                aria-expanded={expanded}
                onClick={row.getToggleExpandedHandler()}
            >
                <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", expanded && "rotate-90")} />
                <span className="truncate">{label}</span>
            </button>
            <span className="work-count">{row.subRows.length}</span>
        </div>
    );
}
