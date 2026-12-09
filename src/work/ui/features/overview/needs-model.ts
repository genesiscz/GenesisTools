/**
 * The pure part of the overview's attention list, its projects index, the workers page and the my-work page: each
 * reads one outline of every project (`outline {all}`) and narrows it here, so the pages need no read of their own.
 */
import { waitsForOwner } from "@app/work/ui/features/detail/waits-model";
import { blockersOf } from "@app/work/ui/lib/outline";
import type { OutlineNode } from "@genesiscz/utils/work/tree";

const OPEN_STATES: ReadonlySet<string> = new Set(["spotted", "open", "active", "reopened", "fixed"]);

/** An item node that is not closed; the project nodes above the roots are not items. */
export function isOpenItem(node: Pick<OutlineNode, "type" | "state">): boolean {
    return node.type !== "project" && OPEN_STATES.has(node.state);
}

export type AttentionKind = "overdue" | "due-soon" | "critical" | "blocked";

export const ATTENTION_LABEL: Record<AttentionKind, string> = {
    overdue: "Overdue",
    "due-soon": "Due this week",
    critical: "Critical",
    blocked: "Blocked",
};

export const ATTENTION_ORDER: readonly AttentionKind[] = ["overdue", "due-soon", "critical", "blocked"];

export interface AttentionLine {
    ref: string;
    project: string;
    title: string;
    type: string;
    state: string;
    severity?: string;
    due?: string;
    worker?: string;
    blockedBy: number;
    /** Why it is on the list, most urgent first; the first one sorts it. */
    kinds: AttentionKind[];
}

/** How many days ahead "due this week" looks, today included. */
export const DUE_SOON_DAYS = 7;

/** The local YYYY-MM-DD that is `days` after `day`. */
export function addDaysToKey(day: string, days: number): string {
    const [year, month, date] = day.split("-").map(Number);
    const next = new Date(year ?? 1970, (month ?? 1) - 1, (date ?? 1) + days);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`;
}

/** Why one open item needs the owner: late, due within the week, Critical, or blocked by open work. */
export function attentionKinds(
    node: Pick<OutlineNode, "due" | "severity" | "blockedBy" | "outsideBlockers">,
    today: string
): AttentionKind[] {
    const kinds: AttentionKind[] = [];

    if (node.due !== undefined && node.due < today) {
        kinds.push("overdue");
    } else if (node.due !== undefined && node.due < addDaysToKey(today, DUE_SOON_DAYS)) {
        kinds.push("due-soon");
    }

    if (node.severity === "critical") {
        kinds.push("critical");
    }

    if (blockersOf(node) > 0) {
        kinds.push("blocked");
    }

    return kinds;
}

/**
 * Every open item across projects that is late, due this week, Critical or blocked: overdue first (the oldest due
 * first), then due soon (the nearest first), then Critical, then blocked.
 */
export function attentionLines(nodes: readonly OutlineNode[], today: string): AttentionLine[] {
    const lines: AttentionLine[] = [];

    for (const node of nodes) {
        if (!isOpenItem(node)) {
            continue;
        }

        const kinds = attentionKinds(node, today);

        if (kinds.length === 0) {
            continue;
        }

        lines.push({
            ref: node.ref,
            project: node.project,
            title: node.title,
            type: node.type,
            state: node.state,
            blockedBy: blockersOf(node),
            kinds,
            ...(node.severity !== undefined ? { severity: node.severity } : {}),
            ...(node.due !== undefined ? { due: node.due } : {}),
            ...(node.worker !== undefined ? { worker: node.worker } : {}),
        });
    }

    const rank = (line: AttentionLine) => ATTENTION_ORDER.indexOf(line.kinds[0] ?? "blocked");
    return lines.sort(
        (a, b) =>
            rank(a) - rank(b) ||
            (a.due ?? "9999").localeCompare(b.due ?? "9999") ||
            a.project.localeCompare(b.project) ||
            a.ref.localeCompare(b.ref)
    );
}

/** How many lines of each kind there are; a line counts once, under its first kind. */
export function attentionCounts(lines: readonly AttentionLine[]): Record<AttentionKind, number> {
    const counts: Record<AttentionKind, number> = { overdue: 0, "due-soon": 0, critical: 0, blocked: 0 };

    for (const line of lines) {
        for (const kind of line.kinds) {
            counts[kind]++;
        }
    }

    return counts;
}

export interface ProjectStats {
    project: string;
    /** Items that are not closed, spotted ones included. */
    open: number;
    active: number;
    spotted: number;
    /** Fixed by an agent, waiting for the owner's confirm. */
    waits: number;
    overdue: number;
    dueSoon: number;
    /** The newest change of an open item (ISO), or undefined for a project with no open item. */
    lastChange?: string;
    /** Done and dropped out of every item of the project, in whole percent; 0 for an empty project (M2-21). */
    closedShare: number;
    /** Every item of the project, closed ones included, from its project node. */
    total: number;
}

export type ProjectStatsKey = Exclude<keyof ProjectStats, "project">;

const EMPTY_STATS: Omit<ProjectStats, "project"> = {
    open: 0,
    active: 0,
    spotted: 0,
    waits: 0,
    overdue: 0,
    dueSoon: 0,
    closedShare: 0,
    total: 0,
};

/** The numbers of each project's open items, for the projects index; every named project gets a row. */
export function projectStats(
    nodes: readonly OutlineNode[],
    projects: readonly string[],
    today: string
): ProjectStats[] {
    const byProject = new Map<string, ProjectStats>(projects.map((project) => [project, { project, ...EMPTY_STATS }]));
    const soon = addDaysToKey(today, DUE_SOON_DAYS);
    const rowOf = (project: string): ProjectStats => {
        let stats = byProject.get(project);

        if (stats === undefined) {
            stats = { project, ...EMPTY_STATS };
            byProject.set(project, stats);
        }

        return stats;
    };

    for (const node of nodes) {
        // The project node of an outline across projects counts every item, closed ones too.
        if (node.type === "project") {
            const stats = rowOf(node.project);
            stats.total = node.rollup.total;
            stats.closedShare =
                node.rollup.total === 0
                    ? 0
                    : Math.round((100 * (node.rollup.total - node.rollup.open)) / node.rollup.total);
            continue;
        }

        if (!isOpenItem(node)) {
            continue;
        }

        const stats = rowOf(node.project);

        stats.open++;
        stats.active += node.state === "active" ? 1 : 0;
        stats.spotted += node.state === "spotted" ? 1 : 0;
        stats.waits += node.state === "fixed" ? 1 : 0;

        if (node.due !== undefined) {
            stats.overdue += node.due < today ? 1 : 0;
            stats.dueSoon += node.due >= today && node.due < soon ? 1 : 0;
        }

        if (stats.lastChange === undefined || node.updatedTs > stats.lastChange) {
            stats.lastChange = node.updatedTs;
        }
    }

    return [...byProject.values()];
}

/** The index sorted by one column; numbers and the last change largest first, the name A to Z. */
export function sortProjectStats(rows: readonly ProjectStats[], key: ProjectStatsKey | "project"): ProjectStats[] {
    return [...rows].sort((a, b) => {
        if (key === "project") {
            return a.project.localeCompare(b.project);
        }

        if (key === "lastChange") {
            return (b.lastChange ?? "").localeCompare(a.lastChange ?? "") || a.project.localeCompare(b.project);
        }

        return b[key] - a[key] || a.project.localeCompare(b.project);
    });
}

export interface ClaimLine {
    ref: string;
    project: string;
    title: string;
    type: string;
    /** When it became active: the claim's age. */
    since: string;
    updated: string;
}

export interface WorkerCard {
    /** The worker label the store gives ("claude-code 3f4e9da4", "Owner · web"). */
    worker: string;
    claims: ClaimLine[];
    /** The oldest claim (ISO). */
    oldest: string;
    /** The newest change on any of its items (ISO). */
    lastChange: string;
    /** Every claim's session is gone (triage's "active, worker gone" for each of them). */
    gone: boolean;
    /** Claims whose session triage calls gone. */
    goneClaims: number;
}

/**
 * One card per worker that holds active items, gone workers first, then by the oldest claim. `goneRefs` are the
 * items triage lists as "active, worker gone".
 */
export function workerCards(nodes: readonly OutlineNode[], goneRefs: ReadonlySet<string>): WorkerCard[] {
    const byWorker = new Map<string, ClaimLine[]>();

    for (const node of nodes) {
        if (node.type === "project" || node.state !== "active") {
            continue;
        }

        const worker = node.worker ?? "No worker";
        const list = byWorker.get(worker) ?? [];
        list.push({
            ref: node.ref,
            project: node.project,
            title: node.title,
            type: node.type,
            since: node.stateSinceTs,
            updated: node.updatedTs,
        });
        byWorker.set(worker, list);
    }

    const cards = [...byWorker.entries()].map(([worker, claims]): WorkerCard => {
        claims.sort((a, b) => a.since.localeCompare(b.since));
        const goneClaims = claims.filter((claim) => goneRefs.has(claim.ref)).length;
        return {
            worker,
            claims,
            oldest: claims[0]?.since ?? "",
            lastChange: claims.reduce((newest, claim) => (claim.updated > newest ? claim.updated : newest), ""),
            gone: goneClaims > 0 && goneClaims === claims.length,
            goneClaims,
        };
    });

    return cards.sort(
        (a, b) => Number(b.goneClaims > 0) - Number(a.goneClaims > 0) || a.oldest.localeCompare(b.oldest)
    );
}

/** A journal line as the workers page reads it: who wrote it and when. */
export interface ActorChange {
    ts: string;
    /** "owner", or the session id. */
    actor: string;
    /** The harness or the owner's surface. */
    surface?: string;
}

/**
 * The newest journal line the worker itself wrote, by the store's worker label ("claude-code 3f4e9da4" is the
 * harness and the first 8 characters of the session id; "Owner · web" the owner at that surface). Undefined when
 * none of the given lines is its.
 */
export function workerLastSeen(changes: readonly ActorChange[], worker: string): string | undefined {
    const owner = /^Owner(?: · (.+))?$/.exec(worker);
    const agent = owner === null ? /^(\S+) (\S{1,8})$/.exec(worker) : null;
    let newest: string | undefined;

    for (const change of changes) {
        const mine =
            owner !== null
                ? change.actor === "owner" && (owner[1] === undefined || change.surface === owner[1])
                : agent !== null && change.surface === agent[1] && change.actor.startsWith(agent[2] ?? "");

        if (mine && (newest === undefined || change.ts > newest)) {
            newest = change.ts;
        }
    }

    return newest;
}

/** An owner worker label: the store names the owner "Owner" or "Owner · <surface>". */
export function isOwnerWorker(worker: string | undefined): boolean {
    return worker === "Owner" || (worker?.startsWith("Owner · ") ?? false);
}

export const MY_WORK_TABS = ["active", "asked", "waits", "created", "spotted"] as const;
export type MyWorkTab = (typeof MY_WORK_TABS)[number];

export const MY_WORK_TAB_LABEL: Record<MyWorkTab, string> = {
    active: "Active",
    asked: "Waits for me",
    waits: "To confirm",
    created: "Created by me",
    spotted: "Spotted by me",
};

export function parseMyWorkTab(value: unknown): MyWorkTab | undefined {
    return MY_WORK_TABS.find((tab) => tab === value);
}

/**
 * The open items of each my-work tab. Active: the owner holds them. Waits for me: their wait names the owner. To
 * confirm: an agent fixed them and only the owner confirms. Created and spotted by me: the refs the owner's own "created" journal lines name (spotted ones
 * started in the state spotted), still open.
 */
export function myWork(
    nodes: readonly OutlineNode[],
    mine: { created: ReadonlySet<string>; spotted: ReadonlySet<string> }
): Record<MyWorkTab, OutlineNode[]> {
    const tabs: Record<MyWorkTab, OutlineNode[]> = { active: [], asked: [], waits: [], created: [], spotted: [] };

    for (const node of nodes) {
        if (!isOpenItem(node)) {
            continue;
        }

        if (node.state === "active" && isOwnerWorker(node.worker)) {
            tabs.active.push(node);
        }

        if (node.waiting !== undefined && waitsForOwner(node.waiting.who)) {
            tabs.asked.push(node);
        }

        if (node.state === "fixed") {
            tabs.waits.push(node);
        }

        if (mine.spotted.has(node.ref)) {
            tabs.spotted.push(node);
        } else if (mine.created.has(node.ref)) {
            tabs.created.push(node);
        }
    }

    return tabs;
}

/** Nodes grouped by project, projects A to Z, each list in the order it came. */
export function byProject<T extends { project: string }>(rows: readonly T[]): [string, T[]][] {
    const groups = new Map<string, T[]>();

    for (const row of rows) {
        const list = groups.get(row.project) ?? [];
        list.push(row);
        groups.set(row.project, list);
    }

    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}
