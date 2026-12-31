/**
 * The pure part of the overview and the triage page: the triage counts, the lines a project shows, and the rows of
 * the list of every item, narrowed to the fields the overview asks for.
 */
import type { PairingFace } from "@app/work/ui/lib/pairing";
import type { Tone } from "@app/work/ui/lib/vocab";
import type { ListResult, WorkResults } from "@genesiscz/utils/work/handlers";
import type { ItemType, Severity } from "@genesiscz/utils/work/model/vocab";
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
    "found-untouched",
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
    spotted: { label: "Spotted", hint: "Seen by an agent or an integration and not judged yet.", tone: "muted" },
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
    "found-untouched": {
        label: "Found, not touched for a week",
        hint: "An integration found it, and nobody judged it for 7 days. Select the group to drop it in one step. Nothing is dropped by itself.",
        tone: "muted",
    },
};

/** Accept turns spotted into open, so the store refuses it on a reopened or an active item. */
const ACCEPTABLE: ReadonlySet<TriageGroup> = new Set<TriageGroup>([
    "spotted",
    "spotted-in-finished",
    "found-untouched",
]);

export function triageCounts(rows: readonly TriageRow[]): Record<TriageGroup, number> {
    const counts: Record<TriageGroup, number> = {
        "awaits-owner": 0,
        spotted: 0,
        "spotted-in-finished": 0,
        "reopened-no-worker": 0,
        "active-worker-gone": 0,
        "found-untouched": 0,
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
 * epic; those are left out, and an epic is indented by the epics above it, also across the other items between them.
 */
export function epicLines(outline: OutlineResult): EpicLine[] {
    const lines: EpicLine[] = [];
    const depthOf = new Map<string, number>();

    for (const node of outline.nodes) {
        const parentDepth = node.above === null ? undefined : depthOf.get(node.above);

        if (!node.match || node.type !== "epic") {
            // Any other item hands the depth of the epic above it on to what hangs below it.
            if (parentDepth !== undefined) {
                depthOf.set(node.ref, parentDepth);
            }

            continue;
        }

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
    project: string;
    /** The outside item as the row gives it: the connector, the tracker's name, the key and the address. */
    pairing: PairingFace;
    state: "failed" | "drift";
    note?: string;
}

/** The pairing states that need the owner: a failed push loses work outside, a drift waits for a choice. */
export const PAIRING_ISSUE_STATES = ["failed", "drift"] as const;

/**
 * The failed and drifted pairings in the rows of `list { pairing: PAIRING_ISSUE_STATES }`: each row carries its
 * pairings in those states, also for an item that is in no tree and no triage group.
 */
export function pairingIssues(rows: ListResult | undefined): PairingIssue[] {
    const seen = new Set<string>();
    const issues: PairingIssue[] = [];

    for (const raw of rows ?? []) {
        const row: Record<string, unknown> = { ...raw };
        const ref = text(row, "ref");
        const title = text(row, "title");
        const project = text(row, "project");

        if (ref === undefined || title === undefined || project === undefined || !Array.isArray(row.pairings)) {
            continue;
        }

        for (const entry of row.pairings) {
            const pairing: Record<string, unknown> = typeof entry === "object" && entry !== null ? { ...entry } : {};
            const state = text(pairing, "state");
            const connector = text(pairing, "connector");
            const remoteKey = text(pairing, "remoteKey");

            if ((state !== "failed" && state !== "drift") || connector === undefined || remoteKey === undefined) {
                continue;
            }

            const key = `${ref}\u0000${connector}\u0000${remoteKey}`;

            if (seen.has(key)) {
                continue;
            }

            seen.add(key);
            const note = text(pairing, "note");
            const displayName = text(pairing, "displayName");
            const url = text(pairing, "url");
            issues.push({
                ref,
                title,
                project,
                pairing: {
                    connector,
                    ...(displayName !== undefined ? { displayName } : {}),
                    remoteKey,
                    ...(url !== undefined ? { url } : {}),
                },
                state,
                ...(note !== undefined ? { note } : {}),
            });
        }
    }

    // A failed push loses work outside; a drift waits for a choice. Failed first.
    return issues.sort((a, b) => Number(a.state === "drift") - Number(b.state === "drift"));
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Who spotted a triage row, as the item detail names a session: its title when it left one, else its harness and
 * the first 8 characters of its id ("claude-code · 3f4e9da4"), never the bare id (W2-46).
 */
export function spotterLabel(row: Pick<TriageRow, "spottedBy" | "spottedHarness">): string | undefined {
    const who = row.spottedBy;

    if (who === undefined || !SESSION_ID.test(who)) {
        return who;
    }

    return row.spottedHarness !== undefined ? `${row.spottedHarness} · ${who.slice(0, 8)}` : who.slice(0, 8);
}

/** "Spotted: " is how an agent's spot title often starts; an accepted item does not need it. */
export function acceptTitle(title: string): string {
    const stripped = title.replace(/^spotted:\s*/i, "").trim();
    return stripped.length > 0 ? stripped : title;
}

/** A title as two rows compare it for a duplicate: without "Spotted:", case, punctuation and extra spaces. */
export function titleKey(title: string): string {
    return acceptTitle(title)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

/** For each row whose title another row of the list shares: the refs of those other rows, in the list's order. */
export function duplicateRefs(rows: readonly Pick<TriageRow, "ref" | "title">[]): Map<string, string[]> {
    const byKey = new Map<string, string[]>();

    for (const row of rows) {
        const key = titleKey(row.title);
        byKey.set(key, [...(byKey.get(key) ?? []), row.ref]);
    }

    const out = new Map<string, string[]>();

    for (const refs of byKey.values()) {
        if (refs.length < 2) {
            continue;
        }

        for (const ref of refs) {
            out.set(
                ref,
                refs.filter((other) => other !== ref)
            );
        }
    }

    return out;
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

/** How many of a project's last changes the overview asks for. */
export const RECENT_KEPT = 8;

function newestFirst(a: ItemLine, b: ItemLine): number {
    return b.updated.localeCompare(a.updated);
}

/** The active items of each project, the last changed first. */
export function activeByProject(lines: readonly ItemLine[]): Map<string, ItemLine[]> {
    const out = new Map<string, ItemLine[]>();

    for (const line of lines.filter((entry) => entry.state === "active").sort(newestFirst)) {
        const list = out.get(line.project) ?? [];
        list.push(line);
        out.set(line.project, list);
    }

    return out;
}

/** The refs a write took from the triage list, and the read of the list it was made on. */
export interface TakenRows {
    readAt: number;
    refs: ReadonlySet<string>;
}

/**
 * The triage rows with the ones a write just took left out. It holds only for the read the write was made on: a
 * newer read says itself what is still there.
 */
export function withoutTaken<T extends { ref: string }>(rows: readonly T[], taken: TakenRows, readAt: number): T[] {
    return rows.filter((row) => taken.readAt !== readAt || !taken.refs.has(row.ref));
}

/** The dialog's choices for an accept (W3-40): the type, the severity, a parent and, for one item, the title. */
export interface AcceptChoice {
    type: ItemType;
    severity: Severity | undefined;
    parent: string | undefined;
    title: string;
}

/** The writes of one accept, as the triage page sends them. */
export interface AcceptWrites {
    /** True when the store changed no item. */
    accept(): Promise<boolean>;
    retitle(ref: string, title: string): Promise<void>;
    move(ref: string, parent: string): Promise<void>;
    clearSeverity(ref: string): Promise<void>;
    /** Takes the one undo entry of this accept, before any later write that can fail. */
    record(done: AcceptDone): void;
}

export interface AcceptDone {
    /** False for a second try: the items were accepted before, and only the severity is left to clear. */
    accepted: boolean;
    clears: boolean;
    retitled: boolean;
    /** The rows moved under the parent so far; it grows after `record`, so an undo reads it when it runs. */
    moved: ReadonlySet<string>;
}

/** Accepts the rows and applies the dialog's other choices; false when nothing was left to change. */
export async function acceptRows({
    refs,
    before,
    choice,
    writes,
}: {
    refs: readonly string[];
    before: readonly TriageRow[];
    choice: AcceptChoice;
    writes: AcceptWrites;
}): Promise<boolean> {
    const accepted = !(await writes.accept());
    // The dialog starts at the severity the rows share, so "Not judged" on such rows is a choice to clear it.
    const shared = before[0]?.severity;
    const clears =
        choice.severity === undefined && shared !== undefined && before.every((row) => row.severity === shared);

    // A row that still shows that severity was accepted by an earlier try whose clear failed.
    if (!accepted && !clears) {
        return false;
    }

    const single = refs.length === 1 ? before.find((row) => row.ref === refs[0]) : undefined;
    const title = choice.title.trim();
    const retitled = accepted && single !== undefined && title.length > 0 && title !== single.title;
    const moved = new Set<string>();
    writes.record({ accepted, clears, retitled, moved });

    if (retitled && single !== undefined) {
        await writes.retitle(single.ref, title);
    }

    if (accepted && choice.parent !== undefined) {
        for (const ref of refs) {
            await writes.move(ref, choice.parent);
            moved.add(ref);
        }
    }

    if (clears) {
        for (const ref of refs) {
            await writes.clearSeverity(ref);
        }
    }

    return true;
}
