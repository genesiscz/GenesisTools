/**
 * The column heads of the list, on the row's own flex line so every name stands over its cells. A head sorts on a
 * press (Shift adds it as one more key), says its order to a screen reader (aria-sort), drags to another place among
 * the other heads, and its right edge drags the column wider or narrower (a double click takes the default back). The
 * tags, worker and age heads keep the row's fixed end.
 */
import { headWords } from "@app/work/ui/features/grid/column-words";
import { COLUMN_DETAIL, COLUMN_LABEL, cellStyle, movableColumns, rowCells } from "@app/work/ui/features/grid/columns";
import { type GridColumn, type SortKey, sortWords } from "@app/work/ui/features/grid/rows";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ArrowDown, ArrowUp } from "@ui/vitrinka/atoms/icons";
import { KICKER_FACE } from "@ui/vitrinka/atoms/text";
import { Circle } from "lucide-react";
import { type DragEvent, type KeyboardEvent, type PointerEvent, type ReactNode, useRef, useState } from "react";

export interface GridHeadProps {
    /** Every shown column, in order. */
    columns: readonly GridColumn[];
    sorting: readonly SortKey[];
    /** Absent: the heads do not sort (the tree keeps its own order). */
    onSort?: (column: GridColumn, add: boolean) => void;
    /** The width of a column now, in px, for the start of a drag. */
    widthOf: (column: GridColumn) => number;
    /** A new width while the edge moves (live) and when it is let go (kept). Undefined: the default. */
    onResize: (column: GridColumn, width: number | undefined, done: boolean) => void;
    onMove: (column: GridColumn, before: GridColumn | undefined) => void;
    select: { checked: boolean; indeterminate: boolean; onChange: (checked: boolean) => void; label: string };
}

const STEP_PX = 16;
/** The sort arrow and the gap before it, so a sorted head keeps its words whole too. */
const SORT_MARK_PX = 16;

/**
 * The kit lets a head's words run past their cell (overflow visible, no ellipsis), so a long head wrote over the next
 * one ("Waiting sinSnoozed until", V-17). The words end in an ellipsis instead, and the tooltip holds the whole name.
 */
const CUT_WORDS = { overflow: "hidden", textOverflow: "ellipsis" } as const;

/** The head cell an edge sits in. */
function cellOf(edge: HTMLElement): HTMLElement | null {
    return edge.parentElement;
}

/** The least width that keeps the head's words whole with room for the sort arrow: measured, so it holds in either look. */
function headRoom(edge: HTMLElement): number {
    const words = cellOf(edge)?.querySelector<HTMLElement>(".kit-head-label");
    return words === null || words === undefined ? 0 : Math.ceil(words.scrollWidth) + SORT_MARK_PX;
}

/** The width the cell has on screen, so a drag starts where the edge is even when the default came from the theme. */
function shownWidth(edge: HTMLElement, fallback: number): number {
    const width = cellOf(edge)?.getBoundingClientRect().width;
    return width === undefined || width === 0 ? fallback : width;
}

function ariaSort(key: SortKey | undefined): "ascending" | "descending" | undefined {
    return key === undefined ? undefined : key.desc ? "descending" : "ascending";
}

function ResizeEdge({
    column,
    widthOf,
    onResize,
}: Pick<GridHeadProps, "widthOf" | "onResize"> & { column: GridColumn }) {
    const start = useRef<{ x: number; width: number; least: number } | undefined>(undefined);
    const name = COLUMN_LABEL[column];

    const move = (event: PointerEvent<HTMLSpanElement>): void => {
        if (start.current !== undefined) {
            onResize(
                column,
                Math.max(start.current.least, start.current.width + event.clientX - start.current.x),
                false
            );
        }
    };

    return (
        // A separator that takes the focus is the ARIA pattern of a splitter: arrows move it.
        <span
            role="separator"
            aria-orientation="vertical"
            aria-label={`Width of ${name}. Arrows change it, a double click takes the default back.`}
            aria-valuenow={Math.round(widthOf(column))}
            tabIndex={0}
            className="work-col-edge"
            onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                const edge = event.currentTarget;
                start.current = {
                    x: event.clientX,
                    width: shownWidth(edge, widthOf(column)),
                    least: headRoom(edge),
                };
            }}
            onPointerMove={move}
            onPointerUp={(event) => {
                if (start.current !== undefined) {
                    onResize(
                        column,
                        Math.max(start.current.least, start.current.width + event.clientX - start.current.x),
                        true
                    );
                    start.current = undefined;
                }
            }}
            onPointerCancel={() => {
                start.current = undefined;
            }}
            onDoubleClick={(event) => {
                event.stopPropagation();
                onResize(column, undefined, true);
            }}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event: KeyboardEvent<HTMLSpanElement>) => {
                if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                    event.preventDefault();
                    const edge = event.currentTarget;
                    const width = shownWidth(edge, widthOf(column)) + (event.key === "ArrowLeft" ? -STEP_PX : STEP_PX);
                    onResize(column, Math.max(headRoom(edge), width), true);
                }
            }}
        />
    );
}

export function GridHead({ columns, sorting, onSort, widthOf, onResize, onMove, select }: GridHeadProps) {
    const [dragging, setDragging] = useState<GridColumn>();
    const [over, setOver] = useState<{ column: GridColumn; after: boolean }>();
    const several = sorting.length > 1;
    const cells = rowCells(columns);
    /** The end of the row is in a fixed order, so only the heads before it drag. */
    const draggable = movableColumns(columns);
    const movable = (column: GridColumn) => draggable.includes(column);

    const label = (column: GridColumn, mark?: ReactNode) => {
        const at = sorting.findIndex((key) => key.id === column);
        const key = sorting[at];
        const words = mark ?? (
            <span className="kit-head-label truncate" style={CUT_WORDS}>
                {headWords(column)}
            </span>
        );

        if (onSort === undefined) {
            return (
                <span
                    title={`${COLUMN_LABEL[column]}: ${COLUMN_DETAIL[column]}`}
                    className="inline-flex min-w-0 items-center"
                >
                    {words}
                </span>
            );
        }

        const now =
            key === undefined
                ? "not sorted"
                : `sorted ${sortWords(column, key.desc)}${several ? `, key ${at + 1} of ${sorting.length}` : ""}`;
        return (
            <button
                type="button"
                className={cn(
                    "inline-flex min-w-0 cursor-pointer items-center gap-1 rounded-[var(--r-check)] border-0 bg-transparent p-0 text-left [font:inherit] [letter-spacing:inherit] text-inherit hover:text-vk-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-vk-accent",
                    key !== undefined && "text-vk-foreground"
                )}
                aria-label={`${COLUMN_LABEL[column]}, ${now}. Shift and a click adds it to the sort.`}
                // The whole name leads the tooltip: a short head ("Snoozed") or a narrow column cuts it.
                title={`${COLUMN_LABEL[column]}: ${COLUMN_DETAIL[column]} ${key === undefined ? "Click to sort, Shift-click to add it to the sort." : `Sorted ${sortWords(column, key.desc)}.`}`}
                onClick={(event) => onSort(column, event.shiftKey)}
            >
                {words}
                {key !== undefined &&
                    (key.desc ? (
                        <ArrowDown size={12} aria-hidden="true" className="shrink-0" />
                    ) : (
                        <ArrowUp size={12} aria-hidden="true" className="shrink-0" />
                    ))}
                {key !== undefined && several && (
                    <span aria-hidden="true" className="tabular-nums text-[0.625rem]">
                        {at + 1}
                    </span>
                )}
            </button>
        );
    };

    const sortOf = (column: GridColumn) => ariaSort(sorting.find((key) => key.id === column));

    const dropProps = (column: GridColumn) => ({
        onDragOver: (event: DragEvent<HTMLElement>) => {
            if (dragging === undefined || dragging === column) {
                return;
            }

            event.preventDefault();
            const box = event.currentTarget.getBoundingClientRect();
            const after = event.clientX > box.left + box.width / 2;

            if (over?.column !== column || over.after !== after) {
                setOver({ column, after });
            }
        },
        onDragLeave: () => setOver(undefined),
        onDrop: (event: DragEvent<HTMLElement>) => {
            event.preventDefault();

            if (dragging !== undefined && over !== undefined) {
                const at = cells.indexOf(over.column);
                const before = over.after ? cells[at + 1] : over.column;
                onMove(dragging, before === dragging ? cells[at + 2] : before);
            }

            setDragging(undefined);
            setOver(undefined);
        },
    });

    return (
        <div
            role="row"
            aria-label="Column heads"
            className={cn(
                "work-grid-head kit-rule relative -mx-2 flex h-[var(--row-table)] items-center gap-2 px-2",
                KICKER_FACE
            )}
        >
            <span role="columnheader" className="flex w-4 shrink-0 items-center justify-center">
                <input
                    type="checkbox"
                    className="work-head-pick"
                    checked={select.checked}
                    aria-label={select.label}
                    ref={(el) => {
                        if (el) {
                            el.indeterminate = !select.checked && select.indeterminate;
                        }
                    }}
                    onChange={(event) => select.onChange(event.currentTarget.checked)}
                />
            </span>
            <span className="w-3.5 shrink-0" />
            <span
                role="columnheader"
                aria-sort={onSort ? (sortOf("ref") ?? "none") : undefined}
                className="work-row-ref w-[var(--row-col-key)] shrink-0"
            >
                {columns.includes("ref") ? label("ref") : <span className="sr-only">Ref</span>}
            </span>
            <span
                role="columnheader"
                aria-sort={onSort && columns.includes("state") ? (sortOf("state") ?? "none") : undefined}
                className="flex w-4 shrink-0 items-center justify-center"
            >
                {columns.includes("state") && label("state", <Circle className="size-3 shrink-0" aria-hidden="true" />)}
            </span>
            <span
                role="columnheader"
                aria-sort={onSort ? (sortOf("title") ?? "none") : undefined}
                className="flex min-w-40 flex-1 items-center gap-3"
            >
                {label("title")}
                {columns.includes("progress") && label("progress")}
            </span>
            {cells.map((column) => (
                <span
                    key={column}
                    role="columnheader"
                    aria-sort={onSort ? (sortOf(column) ?? "none") : undefined}
                    className={cn(
                        "relative flex min-w-0 shrink items-center",
                        column === "updated" ? "justify-end" : "justify-start",
                        movable(column) && "cursor-grab",
                        dragging === column && "opacity-40",
                        over?.column === column && (over.after ? "work-drop-after" : "work-drop-before")
                    )}
                    style={cellStyle(column, "list")}
                    data-cell={column}
                    draggable={movable(column)}
                    onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = "move";
                        event.dataTransfer.setData("text/plain", column);
                        setDragging(column);
                    }}
                    onDragEnd={() => {
                        setDragging(undefined);
                        setOver(undefined);
                    }}
                    {...(movable(column) ? dropProps(column) : {})}
                >
                    {label(column)}
                    <ResizeEdge column={column} widthOf={widthOf} onResize={onResize} />
                </span>
            ))}
        </div>
    );
}
