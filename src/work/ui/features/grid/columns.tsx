/**
 * The table model of the grid: the TanStack features it uses, the columns with their sort and group values, and the
 * cell faces. Type, ref and title stand in the kit row's lead slots; every other column is a trailing cell, placed on
 * the kit's template by the kit's own name for a cell of that width, or as a named field cell whose width the grid
 * sets (`--grid-col-<id>`).
 */

import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { workerText } from "@app/work/ui/components/worker-face";
import { COLUMN_DETAIL, COLUMN_LABEL } from "@app/work/ui/features/grid/column-words";
import { useGridContext } from "@app/work/ui/features/grid/context";
import { EditCell } from "@app/work/ui/features/grid/EditCell";
import {
    dueBucket,
    estimateBucket,
    type GridColumn,
    type GridItem,
    parentOf,
    updatedBucket,
} from "@app/work/ui/features/grid/rows";
import { StateControl } from "@app/work/ui/features/grid/StateControl";
import { GRID_COLUMNS } from "@app/work/ui/lib/settings";
import type { TimeKind } from "@app/work/ui/lib/time-tone";
import { severityFace, stateFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_STATES, SEVERITIES } from "@genesiscz/utils/work/model/vocab";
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
import type { TaskColumn } from "@ui/vitrinka/domain/task-row";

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
 * A column the kit has no word for is a field cell.
 */
export const KIT_CELL: Partial<Record<GridColumn, TaskColumn>> = {
    state: "state",
    severity: "pri",
    worker: "assignee",
    for: "reporter",
    assignee: "field:assignee",
    waiting: "field:waiting",
    tags: "labels",
    progress: "progress",
    due: "due",
    updated: "updated",
    created: "created",
    start: "field:start",
    estimate: "field:estimate",
    hours: "field:hours",
    stateSince: "field:stateSince",
    parent: "field:parent",
    project: "field:project",
    closed: "field:closed",
    waitingSince: "field:waitingSince",
    snoozedUntil: "field:snoozedUntil",
};

/** The grid column of a TanStack column id. */
export function gridColumnOf(id: string): GridColumn | undefined {
    return GRID_COLUMNS.find((name) => name === id);
}

/** The kit cell a TanStack column stands in, or undefined for a lead column. */
export function kitCellOf(id: string): TaskColumn | undefined {
    const name = gridColumnOf(id);
    return name === undefined ? undefined : KIT_CELL[name];
}

/**
 * The width variable of each column. The kit's own cells read the kit's names; a field cell and the title read ours.
 * A dragged width sets the variable on the grid's root, so no row paints again.
 */
export const CELL_WIDTH: Partial<Record<GridColumn, string>> = {
    title: "--grid-col-title",
    state: "--row-col-state",
    severity: "--row-col-pri",
    worker: "--row-col-assignee",
    for: "--row-col-reporter",
    assignee: "--grid-col-assignee",
    waiting: "--grid-col-waiting",
    tags: "--row-col-labels",
    progress: "--row-col-progress",
    due: "--row-col-due",
    updated: "--row-col-stamp",
    created: "--grid-col-created",
    start: "--grid-col-start",
    estimate: "--grid-col-estimate",
    hours: "--grid-col-hours",
    stateSince: "--grid-col-stateSince",
    parent: "--grid-col-parent",
    project: "--grid-col-project",
    closed: "--grid-col-closed",
    waitingSince: "--grid-col-waitingSince",
    snoozedUntil: "--grid-col-snoozedUntil",
};

/**
 * The default width of each trailing column, in px. Measured on the 1,404 rows of GenesisTools: the widest state with
 * its glyph is 97 px, a worker 148 px, a severity 70 px, a count, a day or an age 52 px. A head's words and its sort
 * arrow fit too: "Estimate" and "Closed on" took 72 and 80 px for that (V-17).
 */
export const DEFAULT_WIDTH: Partial<Record<GridColumn, number>> = {
    state: 100,
    severity: 72,
    worker: 148,
    for: 148,
    assignee: 148,
    waiting: 168,
    tags: 160,
    progress: 64,
    due: 64,
    updated: 64,
    created: 64,
    start: 64,
    estimate: 72,
    hours: 96,
    stateSince: 72,
    parent: 180,
    project: 104,
    closed: 80,
    waitingSince: 72,
    snoozedUntil: 72,
};

/** The least width of the title, in px: below it the cells scroll sideways instead. */
export const TITLE_MIN_PX = 240;

export { COLUMN_DETAIL, COLUMN_LABEL };

/** How many of the item's rows below it are closed, out of all of them. */
function closedOf(node: OutlineNode): number {
    return node.rollup.total - node.rollup.open;
}

/** True for the synthetic top row of one project in the grid across projects. */
export function isProjectNode(node: OutlineNode): boolean {
    return node.type === "project";
}

export function TypeGlyph({ type }: { type: string }) {
    const face = typeFace(type);

    return (
        <span className={cn("work-glyph", toneClass(face.tone))} title={face.label}>
            <LabelIcon kind="type" value={type} />
            <span className="sr-only">{face.label}</span>
        </span>
    );
}

function TextCell({ text, title }: { text: string | undefined; title?: string }) {
    return text === undefined ? null : (
        <span className="min-w-0 truncate" title={title ?? text}>
            {text}
        </span>
    );
}

/** A time column's cell: the time with its tone, as the time settings say. */
function TimeColumn({ node, kind, at }: { node: OutlineNode; kind: TimeKind; at: string | undefined }) {
    const { time, staleDays } = useGridContext();
    return <TimeCell at={at} kind={kind} state={node.state} options={time} stateDays={staleDays} />;
}

/** Since when an item waits for someone; a snooze is a wait on the owner and has its own column. */
function waitingSince(node: OutlineNode): string | undefined {
    return node.waiting === undefined || node.waiting.until !== undefined ? undefined : node.waiting.since;
}

function hoursText(hours: number): string {
    return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} h`;
}

/** The parent's title, from the rows the grid holds. */
function ParentCell({ node }: { node: OutlineNode }) {
    const { titles } = useGridContext();
    const parent = parentOf(node);

    if (parent === undefined || parent.startsWith("project:")) {
        return null;
    }

    const title = titles.get(parent) ?? parent;
    return <TextCell text={title} title={`${title} (${parent})`} />;
}

function ProgressCell({ node }: { node: OutlineNode }) {
    const { rollup } = node;

    if (rollup.total === 0) {
        return null;
    }

    const closed = closedOf(node);
    return (
        <span
            className="tabular-nums"
            title={`${closed} of ${rollup.total} below are done or dropped; ${rollup.open} are open`}
        >
            {closed}/{rollup.total}
        </span>
    );
}

function HoursCell({ node }: { node: OutlineNode }) {
    const hours = node.hours;

    if (hours === undefined || (hours.estimate === 0 && hours.spent === undefined)) {
        return null;
    }

    const estimated = `${hoursText(hours.estimate)} estimated for it and everything below it.`;

    if (hours.spent === undefined) {
        return (
            <span className="tabular-nums" title={`${estimated} No hours are logged yet.`}>
                {hoursText(hours.estimate)}
            </span>
        );
    }

    const left = hours.left ?? Math.max(hours.estimate - hours.spent, 0);
    return (
        <span
            className="tabular-nums"
            title={`${estimated} ${hoursText(hours.spent)} logged, ${hoursText(left)} left.`}
            data-hours-spent
        >
            {hoursText(hours.spent)}
            <span className="text-muted-foreground"> / {hoursText(hours.estimate)}</span>
        </span>
    );
}

const column = createColumnHelper<GridFeatures, GridItem>();

/** The group of the parent column, by ref; empty for none. */
function parentGroup(item: GridItem): string {
    const parent = parentOf(item.node);
    return parent === undefined || parent.startsWith("project:") ? "" : parent;
}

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
        cell: ({ row }) => (isProjectNode(row.original.node) ? null : <StateControl node={row.original.node} />),
    }),
    column.accessor((item) => (item.node.severity === undefined ? undefined : SEVERITIES.indexOf(item.node.severity)), {
        id: "severity",
        header: COLUMN_LABEL.severity,
        sortFn: "basic",
        // SEVERITIES runs critical first, so "high to low" is the index going up.
        invertSorting: true,
        sortUndefined: "last",
        getGroupingValue: (item) => item.node.severity ?? "",
        cell: ({ row }) => <EditCell field="severity" node={row.original.node} />,
    }),
    column.accessor((item) => (item.node.worker === undefined ? undefined : workerText(item.node.worker)), {
        id: "worker",
        header: COLUMN_LABEL.worker,
        sortFn: "text",
        sortUndefined: "last",
        getGroupingValue: (item) => (item.node.worker === undefined ? "" : workerText(item.node.worker)),
        cell: ({ row }) => {
            const { worker } = row.original.node;
            // The session's name, and a link to the worker's card on the Workers page (M3-11, w_uj1byvlr).
            return worker === undefined ? null : <WorkerName who={worker} link />;
        },
    }),
    column.accessor((item) => item.node.for, {
        id: "for",
        header: COLUMN_LABEL.for,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        cell: ({ row }) => <EditCell field="for" node={row.original.node} />,
    }),
    column.accessor((item) => item.node.assignee?.toLowerCase(), {
        id: "assignee",
        header: COLUMN_LABEL.assignee,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        cell: ({ row }) => <EditCell field="assignee" node={row.original.node} />,
    }),
    column.accessor((item) => item.node.waiting?.who.toLowerCase(), {
        id: "waiting",
        header: COLUMN_LABEL.waiting,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        cell: ({ row }) => <EditCell field="waiting" node={row.original.node} />,
    }),
    column.accessor((item) => (item.node.tags.length === 0 ? undefined : item.node.tags.join(", ").toLowerCase()), {
        id: "tags",
        header: COLUMN_LABEL.tags,
        sortFn: "text",
        sortUndefined: "last",
        // One group per first tag: an item shows once, under its first tag.
        getGroupingValue: (item) => item.node.tags[0]?.toLowerCase() ?? "",
        cell: ({ row }) => <EditCell field="tags" node={row.original.node} />,
    }),
    column.accessor(
        (item) => (item.node.rollup.total === 0 ? undefined : closedOf(item.node) / item.node.rollup.total),
        {
            id: "progress",
            header: COLUMN_LABEL.progress,
            sortFn: "basic",
            sortUndefined: "last",
            enableGrouping: false,
            cell: ({ row }) => <ProgressCell node={row.original.node} />,
        }
    ),
    column.accessor((item) => item.node.due, {
        id: "due",
        header: COLUMN_LABEL.due,
        sortFn: "text",
        sortUndefined: "last",
        getGroupingValue: (item) => dueBucket(item.node.due, item.node.state),
        cell: ({ row }) => <EditCell field="due" node={row.original.node} />,
    }),
    column.accessor((item) => item.node.updatedTs, {
        id: "updated",
        header: COLUMN_LABEL.updated,
        sortFn: "text",
        getGroupingValue: (item) => updatedBucket(item.node.updatedTs),
        cell: ({ row }) => <TimeColumn node={row.original.node} kind="updated" at={row.original.node.updatedTs} />,
    }),
    column.accessor((item) => item.node.createdTs, {
        id: "created",
        header: COLUMN_LABEL.created,
        sortFn: "text",
        enableGrouping: false,
        cell: ({ row }) => <TimeColumn node={row.original.node} kind="created" at={row.original.node.createdTs} />,
    }),
    column.accessor((item) => item.node.start, {
        id: "start",
        header: COLUMN_LABEL.start,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        cell: ({ row }) => <TimeColumn node={row.original.node} kind="start" at={row.original.node.start} />,
    }),
    column.accessor((item) => item.node.estimate, {
        id: "estimate",
        header: COLUMN_LABEL.estimate,
        sortFn: "basic",
        sortUndefined: "last",
        getGroupingValue: (item) => estimateBucket(item.node.estimate),
        cell: ({ row }) => <EditCell field="estimate" node={row.original.node} />,
    }),
    column.accessor(
        (item) =>
            item.node.hours === undefined || item.node.hours.estimate === 0 ? undefined : item.node.hours.estimate,
        {
            id: "hours",
            header: COLUMN_LABEL.hours,
            sortFn: "basic",
            sortUndefined: "last",
            enableGrouping: false,
            cell: ({ row }) => <HoursCell node={row.original.node} />,
        }
    ),
    column.accessor((item) => item.node.stateSinceTs, {
        id: "stateSince",
        header: COLUMN_LABEL.stateSince,
        sortFn: "text",
        enableGrouping: false,
        cell: ({ row }) =>
            isProjectNode(row.original.node) ? null : (
                <TimeColumn node={row.original.node} kind="stateSince" at={row.original.node.stateSinceTs} />
            ),
    }),
    column.accessor((item) => parentGroup(item), {
        id: "parent",
        header: COLUMN_LABEL.parent,
        sortFn: "text",
        getGroupingValue: (item) => parentGroup(item),
        cell: ({ row }) => <ParentCell node={row.original.node} />,
    }),
    column.accessor((item) => item.node.project, {
        id: "project",
        header: COLUMN_LABEL.project,
        sortFn: "text",
        getGroupingValue: (item) => item.node.project,
        // A project is a label with the look the settings give it (w_iuxbgqtw).
        cell: ({ row }) => <LabelChip kind="project" value={row.original.node.project} />,
    }),
    column.accessor((item) => item.node.closedTs, {
        id: "closed",
        header: COLUMN_LABEL.closed,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        cell: ({ row }) => <TimeColumn node={row.original.node} kind="closed" at={row.original.node.closedTs} />,
    }),
    column.accessor((item) => waitingSince(item.node), {
        id: "waitingSince",
        header: COLUMN_LABEL.waitingSince,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        cell: ({ row }) => (
            <TimeColumn node={row.original.node} kind="waitingSince" at={waitingSince(row.original.node)} />
        ),
    }),
    column.accessor((item) => item.node.waiting?.until, {
        id: "snoozedUntil",
        header: COLUMN_LABEL.snoozedUntil,
        sortFn: "text",
        sortUndefined: "last",
        enableGrouping: false,
        cell: ({ row }) => (
            <TimeColumn node={row.original.node} kind="snoozedUntil" at={row.original.node.waiting?.until} />
        ),
    }),
]);

/** The words of a group head: the value as the column shows it. */
export function groupWords(columnId: string, value: unknown, titles: ReadonlyMap<string, string>): string {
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
        case "parent":
            return text === "" ? "No parent" : (titles.get(text) ?? text);
        case "tags":
            return text === "" ? "No tag" : text;
        case "due":
            return DUE_GROUP[text] ?? "No due day";
        case "updated":
            return UPDATED_GROUP[text] ?? text;
        case "estimate":
            return ESTIMATE_GROUP[text] ?? "Not estimated";
        case "project":
            return text === "" ? "No project" : text;
        default: {
            const name = gridColumnOf(columnId);
            return text === "" ? `No ${name === undefined ? "value" : COLUMN_LABEL[name].toLowerCase()}` : text;
        }
    }
}

const DUE_GROUP: Record<string, string> = {
    overdue: "Overdue",
    past: "Due before today, closed",
    today: "Due today",
    week: "Due this week",
    later: "Due later",
};

const ESTIMATE_GROUP: Record<string, string> = {
    hour: "Up to 1 hour",
    half: "Up to half a day (4 h)",
    day: "Up to a day (8 h)",
    days: "Up to three days (24 h)",
    more: "More than three days",
};

const UPDATED_GROUP: Record<string, string> = {
    today: "Changed today",
    week: "Changed this week",
    older: "Changed earlier",
};
