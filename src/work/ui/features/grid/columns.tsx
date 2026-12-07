/**
 * The table model of the grid: the TanStack features it uses, the columns with their sort and group values, and the
 * cell faces. Type, ref and title stand in the kit row's lead slots; every other column is a trailing cell, placed on
 * the kit's template by the kit's own name for a cell of that width.
 */

import type { GridColumn, GridItem } from "@app/work/ui/features/grid/rows";
import { StateControl } from "@app/work/ui/features/grid/StateControl";
import { GRID_COLUMNS } from "@app/work/ui/lib/settings";
import { severityFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_STATES, isOpenState, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import {
    columnGroupingFeature,
    columnOrderingFeature,
    columnVisibilityFeature,
    createColumnHelper,
    createExpandedRowModel,
    createGroupedRowModel,
    createSortedRowModel,
    rowExpandingFeature,
    rowSortingFeature,
    sortFn_basic,
    sortFn_text,
    tableFeatures,
} from "@tanstack/react-table";
import { Age } from "@ui/vitrinka/collection/values";
import { type TaskColumn, TaskLabel } from "@ui/vitrinka/domain/task-row";

export const gridFeatures = tableFeatures({
    rowExpandingFeature,
    expandedRowModel: createExpandedRowModel(),
    rowSortingFeature,
    sortedRowModel: createSortedRowModel(),
    columnGroupingFeature,
    groupedRowModel: createGroupedRowModel(),
    columnVisibilityFeature,
    columnOrderingFeature,
    sortFns: { basic: sortFn_basic, text: sortFn_text },
});

export type GridFeatures = typeof gridFeatures;

/** The columns that stand in the row's lead slots, in the kit's fixed order. */
export const LEAD_COLUMNS: readonly GridColumn[] = ["type", "ref", "title"];

/**
 * The kit cell each trailing column stands in. The kit names its cell widths by its own words, so "pri" holds the
 * severity, "assignee" the worker and "reporter" who the item is for: the widths fit, the words in the cells are ours.
 */
export const KIT_CELL: Partial<Record<GridColumn, TaskColumn>> = {
    state: "state",
    severity: "pri",
    worker: "assignee",
    for: "reporter",
    tags: "labels",
    progress: "progress",
    due: "due",
    updated: "updated",
};

/** The grid column of a TanStack column id, or undefined for the hidden parent column. */
export function gridColumnOf(id: string): GridColumn | undefined {
    return GRID_COLUMNS.find((name) => name === id);
}

/** The kit cell a TanStack column stands in, or undefined for a lead column and the parent column. */
export function kitCellOf(id: string): TaskColumn | undefined {
    const name = gridColumnOf(id);
    return name === undefined ? undefined : KIT_CELL[name];
}

/** The kit's width variable of each trailing cell, for the least width of a row. */
export const CELL_WIDTH: Partial<Record<GridColumn, string>> = {
    state: "--row-col-state",
    severity: "--row-col-pri",
    worker: "--row-col-assignee",
    for: "--row-col-reporter",
    tags: "--row-col-labels",
    progress: "--row-col-progress",
    due: "--row-col-due",
    updated: "--row-col-stamp",
};

/**
 * The cell widths of the grid, set on its root over the kit's. Measured on the 1,404 rows of GenesisTools: the widest
 * state with its glyph is 97 px, a worker 148 px, a severity 70 px, a count, a day or an age 52 px. With the kit's
 * widths the title kept about 240 px of a 1,160 px row; the title takes what these leave.
 */
export const CELL_FIT =
    "[--row-col-state:6.25rem] [--row-col-pri:4.5rem] [--row-col-assignee:9.25rem] [--row-col-reporter:9.25rem] [--row-col-labels:8rem] [--row-col-progress:3.5rem] [--row-col-due:3.5rem] [--row-col-stamp:3.5rem]";

export const COLUMN_LABEL: Record<GridColumn, string> = {
    type: "Type",
    ref: "Ref",
    title: "Title",
    state: "State",
    severity: "Severity",
    worker: "Worker",
    for: "For",
    tags: "Tags",
    // The kit's progress cell is narrow: "Closed" fits over "3/5".
    progress: "Closed",
    due: "Due",
    updated: "Updated",
};

/** The column the list groups by parent. It is never shown: the group head names the parent. */
export const PARENT_COLUMN = "parent";

/** How many of the item's rows below it are closed, out of all of them. */
function closedOf(node: OutlineNode): number {
    return node.rollup.total - node.rollup.open;
}

const DAY = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });

function dayLabel(day: string): string {
    const date = new Date(`${day}T00:00:00`);
    return Number.isNaN(date.getTime()) ? day : DAY.format(date);
}

function today(): string {
    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const date = String(now.getDate()).padStart(2, "0");
    return `${now.getFullYear()}-${month}-${date}`;
}

export function TypeGlyph({ type }: { type: string }) {
    const face = typeFace(type);
    const Icon = face.icon;

    return (
        <span className={cn("work-glyph", toneClass(face.tone))} title={face.label}>
            <Icon className="size-3.5" />
            <span className="sr-only">{face.label}</span>
        </span>
    );
}

function SeverityCell({ severity }: { severity: string | undefined }) {
    const face = severityFace(severity);

    if (face === undefined) {
        return null;
    }

    const Icon = face.icon;
    return (
        <span className="inline-flex min-w-0 items-center gap-1.5">
            <Icon className={cn("size-3.5 shrink-0", toneClass(face.tone))} />
            <span className="truncate">{face.label}</span>
        </span>
    );
}

function TextCell({ text }: { text: string | undefined }) {
    return text === undefined ? null : (
        <span className="min-w-0 truncate" title={text}>
            {text}
        </span>
    );
}

function DueCell({ node }: { node: OutlineNode }) {
    if (node.due === undefined) {
        return null;
    }

    const late = node.due < today() && isOpenState(node.state);
    return (
        <time dateTime={node.due} className={cn(late && "work-tone-warn")}>
            {dayLabel(node.due)}
        </time>
    );
}

const column = createColumnHelper<GridFeatures, GridItem>();

export const gridColumns = column.columns([
    column.accessor((item) => item.node.type, {
        id: "type",
        header: COLUMN_LABEL.type,
        sortFn: "text",
        cell: ({ row }) => <TypeGlyph type={row.original.node.type} />,
    }),
    column.accessor((item) => item.node.ref, {
        id: "ref",
        header: COLUMN_LABEL.ref,
        sortFn: "text",
        enableGrouping: false,
    }),
    column.accessor((item) => item.node.title.toLowerCase(), {
        id: "title",
        header: COLUMN_LABEL.title,
        sortFn: "text",
        enableGrouping: false,
    }),
    // The lifecycle order, not the alphabet: spotted, open, active, done, dropped, reopened.
    column.accessor((item) => ITEM_STATES.indexOf(item.node.state), {
        id: "state",
        header: COLUMN_LABEL.state,
        sortFn: "basic",
        getGroupingValue: (item) => item.node.state,
        cell: ({ row }) => <StateControl node={row.original.node} />,
    }),
    column.accessor((item) => (item.node.severity === undefined ? undefined : SEVERITIES.indexOf(item.node.severity)), {
        id: "severity",
        header: COLUMN_LABEL.severity,
        sortFn: "basic",
        sortUndefined: "last",
        getGroupingValue: (item) => item.node.severity ?? "",
        cell: ({ row }) => <SeverityCell severity={row.original.node.severity} />,
    }),
    column.accessor((item) => item.node.worker, {
        id: "worker",
        header: COLUMN_LABEL.worker,
        sortFn: "text",
        sortUndefined: "last",
        getGroupingValue: (item) => item.node.worker ?? "",
        cell: ({ row }) => <TextCell text={row.original.node.worker} />,
    }),
    column.accessor((item) => item.node.for, {
        id: "for",
        header: COLUMN_LABEL.for,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        cell: ({ row }) => <TextCell text={row.original.node.for} />,
    }),
    column.accessor((item) => (item.node.tags.length === 0 ? undefined : item.node.tags.join(", ")), {
        id: "tags",
        header: COLUMN_LABEL.tags,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        // Inline words with a gap, in one line that ends in an ellipsis; the whole list is the title.
        cell: ({ row }) => {
            const { tags } = row.original.node;
            return tags.length === 0 ? null : (
                <span className="block min-w-0 truncate [&>*+*]:ms-2" title={tags.join(", ")}>
                    {tags.map((tag) => (
                        <TaskLabel key={tag}>{tag}</TaskLabel>
                    ))}
                </span>
            );
        },
    }),
    column.accessor(
        (item) => (item.node.rollup.total === 0 ? undefined : closedOf(item.node) / item.node.rollup.total),
        {
            id: "progress",
            header: COLUMN_LABEL.progress,
            sortFn: "basic",
            sortUndefined: "last",
            enableGrouping: false,
            cell: ({ row }) => {
                const { rollup } = row.original.node;
                return rollup.total === 0 ? null : (
                    <span title={`${closedOf(row.original.node)} of ${rollup.total} below are closed`}>
                        {closedOf(row.original.node)}/{rollup.total}
                    </span>
                );
            },
        }
    ),
    column.accessor((item) => item.node.due, {
        id: "due",
        header: COLUMN_LABEL.due,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        cell: ({ row }) => <DueCell node={row.original.node} />,
    }),
    column.accessor((item) => item.node.updatedTs, {
        id: "updated",
        header: COLUMN_LABEL.updated,
        sortFn: "text",
        enableGrouping: false,
        cell: ({ row }) => <Age at={row.original.node.updatedTs} />,
    }),
    column.accessor((item) => item.node.parent ?? "", {
        id: PARENT_COLUMN,
        header: "Parent",
        enableSorting: false,
        enableHiding: false,
    }),
]);
