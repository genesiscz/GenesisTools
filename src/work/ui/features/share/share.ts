/**
 * What the copy and export actions write (M2-24, M2-25, M3-15, M3-16, W3-5): real links to an item and to a view,
 * a markdown list, a standup text, refs, CSV and JSON of the rows on screen. Every function is pure, so the menus and
 * their tests read one set of rules.
 */
import { blockersOf } from "@app/work/ui/lib/outline";
import { stateFace, typeFace } from "@app/work/ui/lib/vocab";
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
    Partial<Pick<OutlineNode, "severity" | "worker" | "for" | "start" | "due" | "estimate">>;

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

/** The local day of a time, YYYY-MM-DD. */
function localDay(date: Date): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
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
            `Done since ${localDay(since)}`,
            rows.filter((node) => node.state === "done" && new Date(node.stateSinceTs) >= since),
        ],
        ["Active", rows.filter((node) => node.state === "active")],
        ["Waits for the owner", rows.filter((node) => node.state === "fixed")],
        ["Blocked", rows.filter((node) => open(node) && blockersOf(node) > 0)],
        ["Ready to start", rows.filter((node) => node.ready)],
    ];
    const lines = [`Standup ${localDay(now)}`];

    for (const [heading, list] of sections) {
        lines.push("", `${heading}:`);
        lines.push(...(list.length === 0 ? ["- nothing"] : list.map((node) => `- ${node.ref} ${node.title}`)));
    }

    return lines.join("\n");
}

/** The columns an export knows, by the grid's column id; a column it does not know is left out. */
const CELL: Record<string, { head: string; text: (node: ShareNode) => string }> = {
    type: { head: "Type", text: (node) => (node.type === "project" ? "Project" : typeFace(node.type).label) },
    state: { head: "State", text: (node) => stateFace(node.state).label },
    severity: { head: "Severity", text: (node) => node.severity ?? "" },
    worker: { head: "Worker", text: (node) => node.worker ?? "" },
    tags: { head: "Tags", text: (node) => node.tags.join(", ") },
    for: { head: "For", text: (node) => node.for ?? "" },
    start: { head: "Start", text: (node) => node.start ?? "" },
    due: { head: "Due", text: (node) => node.due ?? "" },
    estimate: { head: "Estimate (h)", text: (node) => (node.estimate === undefined ? "" : String(node.estimate)) },
    created: { head: "Created", text: (node) => node.createdTs },
    updated: { head: "Updated", text: (node) => node.updatedTs },
    stateSince: { head: "In state since", text: (node) => node.stateSinceTs },
    project: { head: "Project", text: (node) => node.project },
    blocked: { head: "Blocked by", text: (node) => String(blockersOf(node)) },
};

/** The column ids an export writes by default: what a person reads first. */
export const DEFAULT_EXPORT_COLUMNS = ["type", "state", "severity", "worker", "tags", "due", "project"] as const;

function csvCell(value: string): string {
    return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** CSV of the rows with the ref and the title first, then the given columns that an export knows. */
export function rowsAsCsv(nodes: readonly ShareNode[], columns: readonly string[] = DEFAULT_EXPORT_COLUMNS): string {
    const known = columns.filter((id) => Object.hasOwn(CELL, id));
    const head = ["Ref", "Title", ...known.map((id) => CELL[id].head)];
    const body = exportedRows(nodes).map((node) => [node.ref, node.title, ...known.map((id) => CELL[id].text(node))]);
    return [head, ...body].map((row) => row.map(csvCell).join(",")).join("\r\n");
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
    return `${safe}-${localDay(now)}.${extension}`;
}
