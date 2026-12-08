/**
 * The column heads of the grid, on the kit row's own geometry so every name stands over its cells. A head sorts on a
 * press (Shift adds it as one more key), says its order to a screen reader (aria-sort), drags to another place among
 * the trailing heads, and its right edge drags the column wider or narrower (a double click takes the default back).
 */
import { CELL_WIDTH, COLUMN_DETAIL, COLUMN_LABEL, KIT_CELL } from "@app/work/ui/features/grid/columns";
import { type GridColumn, type SortKey, sortWords } from "@app/work/ui/features/grid/rows";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ArrowDown, ArrowUp } from "@ui/vitrinka/atoms/icons";
import { KICKER_FACE } from "@ui/vitrinka/atoms/text";
import { type DragEvent, type KeyboardEvent, type PointerEvent, useRef, useState } from "react";

export interface GridHeadProps {
    /** The shown trailing columns, in order. */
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

function ariaSort(key: SortKey | undefined): "ascending" | "descending" | undefined {
    return key === undefined ? undefined : key.desc ? "descending" : "ascending";
}

function ResizeEdge({
    column,
    widthOf,
    onResize,
}: Pick<GridHeadProps, "widthOf" | "onResize"> & { column: GridColumn }) {
    const start = useRef<{ x: number; width: number } | undefined>(undefined);
    const name = COLUMN_LABEL[column];

    const move = (event: PointerEvent<HTMLSpanElement>): void => {
        if (start.current !== undefined) {
            onResize(column, start.current.width + event.clientX - start.current.x, false);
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
                start.current = { x: event.clientX, width: widthOf(column) };
            }}
            onPointerMove={move}
            onPointerUp={(event) => {
                if (start.current !== undefined) {
                    onResize(column, start.current.width + event.clientX - start.current.x, true);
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
                    onResize(column, widthOf(column) + (event.key === "ArrowLeft" ? -STEP_PX : STEP_PX), true);
                }
            }}
        />
    );
}

export function GridHead({ columns, sorting, onSort, widthOf, onResize, onMove, select }: GridHeadProps) {
    const [dragging, setDragging] = useState<GridColumn>();
    const [over, setOver] = useState<{ column: GridColumn; after: boolean }>();
    const several = sorting.length > 1;

    const label = (column: GridColumn) => {
        const at = sorting.findIndex((key) => key.id === column);
        const key = sorting[at];
        const words = <span className="kit-head-label truncate">{COLUMN_LABEL[column]}</span>;

        if (onSort === undefined) {
            return (
                <span title={COLUMN_DETAIL[column]} className="inline-flex min-w-0 items-center">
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
                title={`${COLUMN_DETAIL[column]} ${key === undefined ? "Click to sort, Shift-click to add it to the sort." : `Sorted ${sortWords(column, key.desc)}.`}`}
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
                const at = columns.indexOf(over.column);
                const before = over.after ? columns[at + 1] : over.column;
                onMove(dragging, before === dragging ? columns[at + 2] : before);
            }

            setDragging(undefined);
            setOver(undefined);
        },
    });

    return (
        <div className="kit-tasks-head min-w-0">
            <div
                role="row"
                aria-label="Column heads"
                className={cn(
                    "kit-task kit-task-head kit-rule relative -mx-2 grid h-[var(--row-table)] items-center gap-x-2 px-2",
                    KICKER_FACE
                )}
            >
                <span role="columnheader" className="kit-task-type flex items-center">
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
                <span
                    role="columnheader"
                    aria-sort={onSort ? (sortOf("ref") ?? "none") : undefined}
                    className="kit-task-key flex items-center"
                >
                    <span className="sr-only">Ref</span>
                </span>
                <span
                    role="columnheader"
                    aria-sort={onSort ? (sortOf("title") ?? "none") : undefined}
                    className="kit-task-title relative flex min-w-0 items-center"
                >
                    {label("title")}
                    <ResizeEdge column="title" widthOf={widthOf} onResize={onResize} />
                </span>
                <span className="kit-task-cells flex items-center gap-x-2">
                    {columns.map((column) => {
                        const kit = KIT_CELL[column];

                        if (kit === undefined || CELL_WIDTH[column] === undefined) {
                            return null;
                        }

                        return (
                            <span
                                key={column}
                                role="columnheader"
                                aria-sort={onSort ? (sortOf(column) ?? "none") : undefined}
                                className={cn(
                                    "kit-cell relative cursor-grab",
                                    dragging === column && "opacity-40",
                                    over?.column === column && (over.after ? "work-drop-after" : "work-drop-before")
                                )}
                                data-cell={kit}
                                data-region="cell"
                                draggable
                                onDragStart={(event) => {
                                    event.dataTransfer.effectAllowed = "move";
                                    event.dataTransfer.setData("text/plain", column);
                                    setDragging(column);
                                }}
                                onDragEnd={() => {
                                    setDragging(undefined);
                                    setOver(undefined);
                                }}
                                {...dropProps(column)}
                            >
                                {label(column)}
                                <ResizeEdge column={column} widthOf={widthOf} onResize={onResize} />
                            </span>
                        );
                    })}
                </span>
            </div>
        </div>
    );
}
