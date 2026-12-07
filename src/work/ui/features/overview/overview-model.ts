/**
 * The pure part of the overview and the triage page: the triage counts, the lines a project shows, and the rows of
 * the list of every item, narrowed to the fields the overview asks for.
 */
import type { Tone } from "@app/work/ui/lib/vocab";
import type { ListResult, TreeResult, WorkResults } from "@genesiscz/utils/work/handlers";
import type { TriageGroup } from "@genesiscz/utils/work/read";
import type { OutlineResult } from "@genesiscz/utils/work/tree";

export type TriageRow = WorkResults["triage"][number];

/** The order the groups show in: what waits for the owner's confirm, what to judge, then what nobody works on. */
export const TRIAGE_GROUPS = [
    "awaits-owner",
    "spotted",
    "spotted-in-finished",
    "reopened-no-worker",
    "active-worker-gone",
] as const satisfies readonly TriageGroup[];

export interface TriageGroupFace {
    label: string;
    hint: string;
    tone: Tone;
}

export const TRIAGE_GROUP_FACE: Record<TriageGroup, TriageGroupFace> = {
    "awaits-owner": {
        label: "Waits for your confirm",
        hint: "An agent fixed it, and only the owner closes this type. Confirm it, or reopen it with what is still wrong.",
        tone: "info",
    },
    spotted: { label: "Spotted", hint: "Seen by an agent and not judged yet.", tone: "muted" },
    "spotted-in-finished": {
        label: "Spotted in finished work",
        hint: "Spotted during a handoff or a task that is done now, so nobody picks it up there.",
        tone: "warn",
    },
    "reopened-no-worker": {
        label: "Reopened, no worker",
        hint: "Reopened, and the session that did it is gone.",
        tone: "warn",
    },
    "active-worker-gone": {
        label: "Active, worker gone",
        hint: "Marked active by a session that is not alive any more.",
        tone: "danger",
    },
};

/** Accept turns spotted into open, so the store refuses it on a reopened or an active item. */
const ACCEPTABLE: ReadonlySet<TriageGroup> = new Set<TriageGroup>(["spotted", "spotted-in-finished"]);

export function triageCounts(rows: readonly TriageRow[]): Record<TriageGroup, number> {
    const counts: Record<TriageGroup, number> = {
        "awaits-owner": 0,
        spotted: 0,
        "spotted-in-finished": 0,
        "reopened-no-worker": 0,
        "active-worker-gone": 0,
    };

    for (const row of rows) {
        counts[row.group] += 1;
    }

    return counts;
}

export interface TriageSection {
    group: TriageGroup;
    rows: TriageRow[];
}

/** The groups that hold a row, in `TRIAGE_GROUPS` order, each in the store's order. */
export function triageSections(rows: readonly TriageRow[]): TriageSection[] {
    return TRIAGE_GROUPS.map((group) => ({ group, rows: rows.filter((row) => row.group === group) })).filter(
        (section) => section.rows.length > 0
    );
}

/** The selected refs that accept can take. */
export function acceptableRefs(rows: readonly TriageRow[], selected: ReadonlySet<string>): string[] {
    return rows.filter((row) => selected.has(row.ref) && ACCEPTABLE.has(row.group)).map((row) => row.ref);
}

/** The selected refs that wait for the owner, which confirm can take. */
export function confirmableRefs(rows: readonly TriageRow[], selected: ReadonlySet<string>): string[] {
    return rows.filter((row) => selected.has(row.ref) && row.group === "awaits-owner").map((row) => row.ref);
}

export interface EpicLine {
    ref: string;
    title: string;
    /** 0 for an epic with no epic above it in this list. */
    depth: number;
    open: number;
    total: number;
    /** Done and dropped below it. */
    closed: number;
}

/**
 * The open epics of an outline asked with `type: ["epic"]`. The outline also carries the items on the path to an
 * epic; those are left out, and an epic is indented by the epics above it, not by those items.
 */
export function epicLines(outline: OutlineResult): EpicLine[] {
    const lines: EpicLine[] = [];
    const depthOf = new Map<string, number>();

    for (const node of outline.nodes) {
        if (!node.match || node.type !== "epic") {
            continue;
        }

        const parentDepth = node.above === null ? undefined : depthOf.get(node.above);
        const depth = parentDepth === undefined ? 0 : parentDepth + 1;
        depthOf.set(node.ref, depth);
        lines.push({
            ref: node.ref,
            title: node.title,
            depth,
            open: node.rollup.open,
            total: node.rollup.total,
            closed: node.rollup.total - node.rollup.open,
        });
    }

    return lines;
}

export interface PairingIssue {
    ref: string;
    title: string;
    /** The tracker's name for itself when the config gives one, else the connector id. */
    connector: string;
    remoteKey: string;
    state: "failed" | "drift";
    note?: string;
}

interface PairedRow {
    ref: string;
    title: string;
    pairings?: { connector: string; displayName?: string; remoteKey: string; state: string; note?: string }[];
}

/**
 * The failed and drifted pairings that `tree` (open epics, handoffs and their members) and `triage` carry. A
 * pairing of an item that is in neither is not here: no read method lists pairings by state.
 */
export function pairingIssues(tree: TreeResult | undefined, triage: readonly TriageRow[] | undefined): PairingIssue[] {
    const rows: PairedRow[] = [
        ...(tree?.containers ?? []).flatMap((container) => [container, ...container.members]),
        ...(triage ?? []),
    ];
    const seen = new Set<string>();
    const issues: PairingIssue[] = [];

    for (const row of rows) {
        for (const pairing of row.pairings ?? []) {
            if (pairing.state !== "failed" && pairing.state !== "drift") {
                continue;
            }

            const key = `${row.ref}\u0000${pairing.connector}\u0000${pairing.remoteKey}`;

            if (seen.has(key)) {
                continue;
            }

            seen.add(key);
            issues.push({
                ref: row.ref,
                title: row.title,
                connector: pairing.displayName ?? pairing.connector,
                remoteKey: pairing.remoteKey,
                state: pairing.state,
                ...(pairing.note !== undefined ? { note: pairing.note } : {}),
            });
        }
    }

    // A failed push loses work outside; a drift waits for a choice. Failed first.
    return issues.sort((a, b) => Number(a.state === "drift") - Number(b.state === "drift"));
}

/** The columns the overview asks `list` for. */
export const ITEM_LINE_FIELDS = ["ref", "project", "state", "type", "title", "worker", "updated"];

export interface ItemLine {
    ref: string;
    project: string;
    state: string;
    type: string;
    title: string;
    worker?: string;
    /** ISO time of the last change. */
    updated: string;
}

function text(row: Record<string, unknown>, key: string): string | undefined {
    const value = row[key];
    return typeof value === "string" ? value : undefined;
}

/** The rows of a `list` asked with `ITEM_LINE_FIELDS`. A row without one of the needed columns is skipped. */
export function itemLines(rows: ListResult): ItemLine[] {
    const lines: ItemLine[] = [];

    for (const raw of rows) {
        const row: Record<string, unknown> = { ...raw };
        const ref = text(row, "ref");
        const project = text(row, "project");
        const state = text(row, "state");
        const type = text(row, "type");
        const title = text(row, "title");
        const updated = text(row, "updated");

        if (ref === undefined || project === undefined || state === undefined || type === undefined) {
            continue;
        }

        if (title === undefined || updated === undefined) {
            continue;
        }

        const worker = text(row, "worker");
        lines.push({ ref, project, state, type, title, updated, ...(worker !== undefined ? { worker } : {}) });
    }

    return lines;
}

export interface ProjectActivity {
    /** Every active item, the last changed first. */
    active: ItemLine[];
    /** The last changed items in any state, newest first, at most `RECENT_KEPT`. */
    recent: ItemLine[];
    /** ISO time of the newest change. */
    lastChange?: string;
}

export const RECENT_KEPT = 8;

function newestFirst(a: ItemLine, b: ItemLine): number {
    return b.updated.localeCompare(a.updated);
}

export function activityByProject(lines: readonly ItemLine[]): Map<string, ProjectActivity> {
    const byProject = new Map<string, ItemLine[]>();

    for (const line of lines) {
        const list = byProject.get(line.project) ?? [];
        list.push(line);
        byProject.set(line.project, list);
    }

    const out = new Map<string, ProjectActivity>();

    for (const [project, list] of byProject) {
        const sorted = [...list].sort(newestFirst);
        out.set(project, {
            active: sorted.filter((line) => line.state === "active"),
            recent: sorted.slice(0, RECENT_KEPT),
            ...(sorted[0] !== undefined ? { lastChange: sorted[0].updated } : {}),
        });
    }

    return out;
}
