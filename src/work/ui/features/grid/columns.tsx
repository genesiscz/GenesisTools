/**
 * The table model of the grid: the TanStack features it uses, the columns with their sort and group values, and the
 * cell faces. Type, ref and title stand in the kit row's lead slots; every other column is a trailing cell, placed on
 * the kit's template by the kit's own name for a cell of that width, or as a named field cell whose width the grid
 * sets (`--grid-col-<id>`).
 */

import { LabelChip, LabelIcon, useLabelsDoc, useSeverityColors } from "@app/work/ui/components/LabelChip";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { WorkerFaceView, WorkerName } from "@app/work/ui/components/WorkerName";
import { type WorkerFace, workerText } from "@app/work/ui/components/worker-face";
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
import { severityColorCss } from "@app/work/ui/lib/labels";
import { GRID_COLUMNS, type ROW_FACTS } from "@app/work/ui/lib/settings";
import type { TimeKind } from "@app/work/ui/lib/time-tone";
import { severityFace, stateFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { ITEM_STATES, SEVERITIES, type Severity } from "@genesiscz/utils/work/model/vocab";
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
import { GitCommitHorizontal, GitPullRequest } from "lucide-react";
import { type CSSProperties, createContext, useContext } from "react";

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

/** The columns the row draws in places of their own, so they are no cells at the row's end. */
const PLACED_COLUMNS: ReadonlySet<GridColumn> = new Set<GridColumn>([...LEAD_COLUMNS, "state", "progress"]);

/** The end of every row, in this order; the other shown columns stand before it, in their own order. */
const TAIL_COLUMNS: readonly GridColumn[] = ["tags", "worker", "updated"];

/** The shown columns a person can put in another order: not placed in a slot of their own and not at the row's end. */
export function movableColumns(shown: readonly GridColumn[]): GridColumn[] {
    return shown.filter((column) => !PLACED_COLUMNS.has(column) && !TAIL_COLUMNS.includes(column));
}

/** The shown columns that are cells at the row's end, in the order the row draws them. */
export function rowCells(shown: readonly GridColumn[]): GridColumn[] {
    return [...movableColumns(shown), ...TAIL_COLUMNS.filter((column) => shown.includes(column))];
}

/**
 * The width of a cell. The list holds every cell to its width, so its sort heads stand over it; the tree has no heads,
 * so tags and the worker take only what their words need. A cell shrinks before anything scrolls sideways.
 */
export function cellStyle(column: GridColumn, mode: "tree" | "list"): CSSProperties {
    const variable = CELL_WIDTH[column];
    const width = variable === undefined ? undefined : `var(${variable})`;

    if (mode === "tree" && (column === "tags" || column === "worker")) {
        return { maxWidth: width };
    }

    return { width };
}

/** The grid column of a TanStack column id. */
export function gridColumnOf(id: string): GridColumn | undefined {
    return GRID_COLUMNS.find((name) => name === id);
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
 * its glyph is 97 px, a worker 148 px (208 px keeps the harness beside the title), a severity 70 px, a count, a day or an age 52 px. A head's words and its sort
 * arrow fit too: "Estimate" and "Closed on" took 72 and 80 px for that (V-17).
 */
export const DEFAULT_WIDTH: Partial<Record<GridColumn, number>> = {
    state: 100,
    severity: 72,
    worker: 208,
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

/** What the row faces share: the worker faces (one map per draw of the grid) and how much a row says. */
export interface RowFacts {
    facts: (typeof ROW_FACTS)[number];
    /** By the word that names the worker: `workerText` of a worker, the maker's label. */
    faces: ReadonlyMap<string, WorkerFace>;
}

export const RowFactsContext = createContext<RowFacts>({ facts: "plain", faces: new Map() });

function WorkerCell({ node }: { node: OutlineNode }) {
    const { facts, faces } = useContext(RowFactsContext);
    const { worker } = node;

    if (worker === undefined) {
        return null;
    }

    const face = faces.get(workerText(worker));
    const live = facts === "agents";

    // The session's name, and a link to the worker's card on the Workers page (M3-11, w_uj1byvlr).
    return face === undefined ? (
        <WorkerName who={worker} link live={live} />
    ) : (
        <WorkerFaceView face={face} link live={live} />
    );
}

const SEVERITY_BARS: Record<Severity, number> = { low: 1, medium: 2, high: 3, critical: 3 };

/** Severity at the row's start: one to three bars, a filled square with ! for critical, dots when nobody judged it. */
export function SeverityBars({ severity }: { severity: Severity | undefined }) {
    const face = severityFace(severity);
    const label = face === undefined ? "No severity" : `Severity ${face.label.toLowerCase()}`;
    const labels = useLabelsDoc();
    const calm = useSeverityColors() === "calm";

    if (severity === "critical") {
        return (
            <span
                role="img"
                aria-label={label}
                title={label}
                className={calm ? "work-tone-danger flex size-3.5" : "flex size-3.5"}
                style={calm ? undefined : { color: severityColorCss(labels, severity) }}
                data-severity={severity}
            >
                <svg viewBox="0 0 14 14" className="size-3.5" aria-hidden="true">
                    <rect x="1" y="1" width="12" height="12" rx="3" fill="currentColor" />
                    <path d="M7 3.5v4.2M7 10.2v.1" stroke="var(--background)" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
            </span>
        );
    }

    const filled = severity === undefined ? 0 : SEVERITY_BARS[severity];

    return (
        <span
            role="img"
            aria-label={label}
            title={label}
            className="flex size-3.5 text-muted-foreground"
            data-severity={severity ?? "none"}
        >
            <svg viewBox="0 0 14 14" className="size-3.5" aria-hidden="true">
                {[0, 1, 2].map((bar) =>
                    severity === undefined ? (
                        <rect
                            key={bar}
                            x={1 + bar * 4.5}
                            y="6.5"
                            width="2.5"
                            height="1.5"
                            fill="currentColor"
                            opacity="0.5"
                        />
                    ) : (
                        <rect
                            key={bar}
                            x={1 + bar * 4.5}
                            y={8 - bar * 3}
                            width="3"
                            height={5 + bar * 3}
                            rx="0.5"
                            fill="currentColor"
                            className={bar < filled ? "text-foreground" : undefined}
                            opacity={bar < filled ? 1 : 0.35}
                        />
                    )
                )}
            </svg>
        </span>
    );
}

const RING_LENGTH = 2 * Math.PI * 5;

/** How many of the rows below are closed, as a ring and two numbers after the title. */
export function ProgressRing({ node }: { node: OutlineNode }) {
    const { rollup } = node;

    if (rollup.total === 0) {
        return null;
    }

    const closed = closedOf(node);
    const words = `${closed} of ${rollup.total} below are done or dropped; ${rollup.open} are open`;

    return (
        <span
            className="flex flex-none items-center gap-1 text-muted-foreground text-[0.75rem] tabular-nums"
            title={words}
        >
            <svg viewBox="0 0 14 14" className="size-3 -rotate-90" aria-hidden="true">
                <circle
                    cx="7"
                    cy="7"
                    r="5"
                    fill="none"
                    stroke="var(--muted-foreground)"
                    strokeOpacity="0.35"
                    strokeWidth="2.5"
                />
                <circle
                    cx="7"
                    cy="7"
                    r="5"
                    fill="none"
                    stroke="var(--work-tone-success)"
                    strokeWidth="2.5"
                    strokeDasharray={`${(closed / rollup.total) * RING_LENGTH} ${RING_LENGTH}`}
                />
            </svg>
            {closed}/{rollup.total}
        </span>
    );
}

/** The newest commit or pull request of an item, or nothing for the other kinds of pointer. */
function pointerWords(
    pointer: NonNullable<OutlineNode["pointer"]>
): { kind: "commit" | "pr"; text: string } | undefined {
    if (pointer.kind === "commit") {
        return { kind: "commit", text: pointer.target.slice(0, 10) };
    }

    const number =
        pointer.kind === "pr" || pointer.kind === "url" ? /\/pull\/(\d+)/.exec(pointer.target)?.[1] : undefined;

    return number === undefined ? undefined : { kind: "pr", text: `#${number}` };
}

/** What `rowFacts: "agents"` adds before the cells: the newest pointer, and who spotted a spotted item. */
export function AgentChips({ node }: { node: OutlineNode }) {
    const { facts, faces } = useContext(RowFactsContext);

    if (facts !== "agents") {
        return null;
    }

    const pointer = node.pointer === undefined ? undefined : pointerWords(node.pointer);
    // The source line after the title already says which integration found it.
    const spotted = node.state === "spotted" && node.origin === undefined;
    const maker = spotted && node.maker !== undefined ? faces.get(node.maker) : undefined;
    const spotter = maker === undefined ? undefined : (maker.title ?? maker.label);

    if (pointer === undefined && spotter === undefined) {
        return null;
    }

    const Icon = pointer?.kind === "commit" ? GitCommitHorizontal : GitPullRequest;

    return (
        <span
            role="cell"
            className="work-row-agent flex min-w-0 shrink-[20] items-center justify-end gap-2"
            data-agent-chips=""
        >
            {pointer !== undefined && (
                <span
                    className="inline-flex flex-none items-center gap-1 rounded-sm border border-[var(--work-hairline)] px-1 font-mono text-[0.6875rem] text-muted-foreground"
                    title={node.pointer?.target}
                    data-pointer-chip={pointer.kind}
                >
                    <Icon className="size-3" aria-hidden="true" />
                    {pointer.text}
                </span>
            )}
            {spotter !== undefined && (
                <span
                    className="min-w-0 max-w-64 truncate text-[0.75rem] text-muted-foreground"
                    title={`Spotted by ${spotter}`}
                >
                    spotted by {spotter}
                </span>
            )}
        </span>
    );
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
        cell: ({ row }) => <WorkerCell node={row.original.node} />,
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
            cell: ({ row }) => <ProgressRing node={row.original.node} />,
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
