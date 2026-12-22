/**
 * What the copy and export actions write (M2-24, M2-25, M3-15, M3-16, W3-5): real links to an item and to a view,
 * a markdown list, a standup text, refs, CSV and JSON of the rows on screen. Every function is pure, so the menus and
 * their tests read one set of rules.
 */

import { workerText } from "@app/work/ui/components/worker-face";
import { WAIT_KIND_LABEL } from "@app/work/ui/features/detail/waits-model";
import { COLUMN_LABEL } from "@app/work/ui/features/grid/column-words";
import { parentOf } from "@app/work/ui/features/grid/rows";
import { dayKey } from "@app/work/ui/lib/dates";
import { blockersOf } from "@app/work/ui/lib/outline";
import { decodedSegment } from "@app/work/ui/lib/search";
import { severityFace, stateFace, typeFace } from "@app/work/ui/lib/vocab";
import { neutralizeCsvFormula } from "@genesiscz/utils/csv";
import { SafeJSON } from "@genesiscz/utils/json";
import type { OutlineNode } from "@genesiscz/utils/work/tree";

/** The fields of a row that the exports read. */
export type ShareNode = Pick<
    OutlineNode,
    | "ref"
    | "title"
    | "type"
    | "state"
    | "project"
    | "tags"
    | "match"
    | "blockedBy"
    | "outsideBlockers"
    | "ready"
    | "createdTs"
    | "updatedTs"
    | "stateSinceTs"
> &
    Partial<
        Pick<
            OutlineNode,
            | "severity"
            | "worker"
            | "for"
            | "start"
            | "due"
            | "estimate"
            | "assignee"
            | "waiting"
            | "hours"
            | "closedTs"
            | "parent"
            | "above"
            | "via"
            | "rollup"
        >
    >;

/** The address of the view without the open item and without an anchor. */
export function viewLink(href: string): string {
    const url = new URL(href);
    url.searchParams.delete("item");
    url.hash = "";
    return url.toString();
}

/**
 * The address of an item: the page it is open on, with its view kept (W3-5) when that page shows the item's project.
 * Any other page (the overview, the settings, another project) gives the item's project page.
 */
export function itemLink(href: string, ref: string, project?: string): string {
    const url = new URL(href);
    url.hash = "";
    const shownProject = url.pathname.startsWith("/p/") ? decodedSegment(url.pathname.split("/")[2] ?? "") : null;
    const onView =
        url.pathname === "/all" || (shownProject !== null && (project === undefined || project === shownProject));

    if (!onView) {
        url.search = "";
        url.pathname = project === undefined ? `/item/${encodeURIComponent(ref)}` : `/p/${encodeURIComponent(project)}`;
    }

    if (onView || project !== undefined) {
        url.searchParams.set("item", ref);
    }

    return url.toString();
}

/** One line of the activity: the item's address with an anchor that scrolls to it. */
export function logLink(href: string, ref: string, seq: number | string, project?: string): string {
    return `${itemLink(href, ref, project)}#log-${seq}`;
}

/** "[w_x Title](url)": square brackets in the title are escaped, so the link stays one link. */
export function markdownLink(ref: string, title: string, url: string): string {
    return `[${ref} ${title.replace(/([[\]])/g, "\\$1")}](${url})`;
}

/** The rows an export holds: the matches, without the project heads of the page across projects. */
export function exportedRows<T extends Pick<ShareNode, "match" | "type">>(nodes: readonly T[]): T[] {
    return nodes.filter((node) => node.match && node.type !== "project");
}

function facts(node: ShareNode): string {
    const parts = [stateFace(node.state).label];

    if (node.severity !== undefined) {
        parts.push(node.severity);
    }

    const blocked = blockersOf(node);

    if (blocked > 0) {
        parts.push(blocked === 1 ? "blocked" : `blocked by ${blocked}`);
    }

    if (node.due !== undefined) {
        parts.push(`due ${node.due}`);
    }

    return parts.join(", ");
}

/** "- [w_x Title](url) (Active, high, due 2026-12-20)", one line per row. */
export function markdownList(nodes: readonly ShareNode[], link: (node: ShareNode) => string): string {
    return exportedRows(nodes)
        .map((node) => `- ${markdownLink(node.ref, node.title, link(node))} (${facts(node)})`)
        .join("\n");
}

export function refsText(nodes: readonly ShareNode[]): string {
    return exportedRows(nodes)
        .map((node) => node.ref)
        .join("\n");
}

/**
 * The text a person pastes into a chat every morning (M3-16): what was finished since the start of the last working
 * day, what is active, what waits for the owner, what is blocked and what is ready to start.
 */
export function standupText(nodes: readonly ShareNode[], now: Date = new Date()): string {
    const rows = exportedRows(nodes);
    // Back to the last working day: Monday and Sunday reach to Friday.
    const back = now.getDay() === 1 ? 3 : now.getDay() === 0 ? 2 : 1;
    const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    const open = (node: ShareNode) => node.state !== "done" && node.state !== "dropped";
    const sections: [string, ShareNode[]][] = [
        [
            `Done since ${dayKey(since)}`,
            rows.filter((node) => node.state === "done" && new Date(node.stateSinceTs) >= since),
        ],
        ["Active", rows.filter((node) => node.state === "active")],
        ["Waits for the owner", rows.filter((node) => node.state === "fixed")],
        ["Blocked", rows.filter((node) => open(node) && blockersOf(node) > 0)],
        ["Ready to start", rows.filter((node) => node.ready)],
    ];
    const lines = [`Standup ${dayKey(now)}`];

    for (const [heading, list] of sections) {
        lines.push("", `${heading}:`);
        lines.push(...(list.length === 0 ? ["- nothing"] : list.map((node) => `- ${node.ref} ${node.title}`)));
    }

    return lines.join("\n");
}

/** What a cell of the export may read besides its row: the titles of the rows on screen, for the Parent column. */
export interface CsvContext {
    titles?: ReadonlyMap<string, string>;
}

interface CsvCell {
    head: string;
    text: (node: ShareNode, context: CsvContext) => string;
}

function hoursCell(node: ShareNode): string {
    const hours = node.hours;

    if (hours === undefined || (hours.estimate === 0 && hours.spent === undefined)) {
        return "";
    }

    return hours.spent === undefined ? String(hours.estimate) : `${hours.spent}/${hours.estimate}`;
}

function waitCell(node: ShareNode): string {
    const wait = node.waiting;

    if (wait === undefined) {
        return "";
    }

    return wait.until !== undefined
        ? `Snoozed until ${wait.until}`
        : `${workerText(wait.who)}: ${WAIT_KIND_LABEL[wait.what].toLowerCase()}`;
}

function parentCell(node: ShareNode, { titles }: CsvContext): string {
    const parent = parentOf({ via: node.via ?? "root", above: node.above ?? null, parent: node.parent });
    return parent === undefined || parent.startsWith("project:") ? "" : (titles?.get(parent) ?? parent);
}

function progressCell(node: ShareNode): string {
    const rollup = node.rollup;
    return rollup === undefined || rollup.total === 0 ? "" : `${rollup.total - rollup.open}/${rollup.total}`;
}

/**
 * The columns an export knows, by the grid's column id, headed with the grid's words for them (w_h1ccwkuh); a number
 * of hours says its unit. A column it does not know is left out.
 */
const CELL: Record<string, CsvCell> = {
    ref: { head: COLUMN_LABEL.ref, text: (node) => node.ref },
    title: { head: COLUMN_LABEL.title, text: (node) => node.title },
    type: {
        head: COLUMN_LABEL.type,
        text: (node) => (node.type === "project" ? "Project" : typeFace(node.type).label),
    },
    state: { head: COLUMN_LABEL.state, text: (node) => stateFace(node.state).label },
    severity: { head: COLUMN_LABEL.severity, text: (node) => severityFace(node.severity)?.label ?? "" },
    worker: { head: COLUMN_LABEL.worker, text: (node) => (node.worker === undefined ? "" : workerText(node.worker)) },
    for: { head: COLUMN_LABEL.for, text: (node) => node.for ?? "" },
    assignee: { head: COLUMN_LABEL.assignee, text: (node) => node.assignee ?? "" },
    waiting: { head: COLUMN_LABEL.waiting, text: waitCell },
    tags: { head: COLUMN_LABEL.tags, text: (node) => node.tags.join(", ") },
    progress: { head: COLUMN_LABEL.progress, text: progressCell },
    due: { head: COLUMN_LABEL.due, text: (node) => node.due ?? "" },
    updated: { head: COLUMN_LABEL.updated, text: (node) => node.updatedTs },
    created: { head: COLUMN_LABEL.created, text: (node) => node.createdTs },
    start: { head: COLUMN_LABEL.start, text: (node) => node.start ?? "" },
    estimate: {
        head: `${COLUMN_LABEL.estimate} (h)`,
        text: (node) => (node.estimate === undefined ? "" : String(node.estimate)),
    },
    hours: { head: `${COLUMN_LABEL.hours} (h)`, text: hoursCell },
    stateSince: { head: `${COLUMN_LABEL.stateSince} since`, text: (node) => node.stateSinceTs },
    parent: { head: COLUMN_LABEL.parent, text: parentCell },
    project: { head: COLUMN_LABEL.project, text: (node) => node.project },
    closed: { head: COLUMN_LABEL.closed, text: (node) => node.closedTs ?? "" },
    waitingSince: {
        head: COLUMN_LABEL.waitingSince,
        text: (node) => (node.waiting === undefined || node.waiting.until !== undefined ? "" : node.waiting.since),
    },
    snoozedUntil: { head: COLUMN_LABEL.snoozedUntil, text: (node) => node.waiting?.until ?? "" },
    blocked: { head: "Blocked by", text: (node) => String(blockersOf(node)) },
};

/** The column ids an export writes when the view names none: what a person reads first. */
export const DEFAULT_EXPORT_COLUMNS = [
    "ref",
    "title",
    "type",
    "state",
    "severity",
    "worker",
    "tags",
    "due",
    "project",
] as const;

/**
 * The columns a CSV writes: the given ones it knows, in their order, so a column the view hides stays out. The title
 * is the row's name and never hides, so a list without it gets it after the ref.
 */
export function csvColumns(columns: readonly string[]): string[] {
    const known = columns.filter((id) => Object.hasOwn(CELL, id));

    if (known.includes("title")) {
        return known;
    }

    const at = known.indexOf("ref") + 1;
    return [...known.slice(0, at), "title", ...known.slice(at)];
}

function csvCell(value: string): string {
    const text = neutralizeCsvFormula(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** CSV of the rows: the given columns an export knows, in their order and with the grid's words, one line per row. */
export function rowsAsCsv(
    nodes: readonly ShareNode[],
    columns: readonly string[] = DEFAULT_EXPORT_COLUMNS,
    context: CsvContext = {}
): string {
    const known = csvColumns(columns);
    const head = known.map((id) => CELL[id].head);
    const body = exportedRows(nodes).map((node) => known.map((id) => CELL[id].text(node, context)));
    return [head, ...body].map((row) => row.map(csvCell).join(",")).join("\r\n");
}

/** What a CSV of these rows holds, for the note after a copy or a download: "12 rows and 8 columns". */
export function csvSummary(rows: number, columns: readonly string[]): string {
    const count = csvColumns(columns).length;
    return `${rows} ${rows === 1 ? "row" : "rows"} and ${count} ${count === 1 ? "column" : "columns"}`;
}

/** JSON of the rows with the fields a reader needs, without the outline's own bookkeeping. */
export function rowsAsJson(nodes: readonly ShareNode[]): string {
    const rows = exportedRows(nodes).map((node) => ({
        ref: node.ref,
        title: node.title,
        type: node.type,
        state: node.state,
        project: node.project,
        severity: node.severity,
        worker: node.worker,
        tags: node.tags,
        for: node.for,
        start: node.start,
        due: node.due,
        estimate: node.estimate,
        blockedBy: node.blockedBy,
        outsideBlockers: node.outsideBlockers ?? 0,
        ready: node.ready,
        createdTs: node.createdTs,
        updatedTs: node.updatedTs,
    }));
    return `${SafeJSON.stringify(rows, null, 2)}\n`;
}

/** A file name for an export: "atlas-web-2026-12-09.csv". */
export function exportName(scope: string, extension: "csv" | "json", now: Date = new Date()): string {
    const safe = scope.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "") || "work";
    return `${safe}-${dayKey(now)}.${extension}`;
}
