/** The row that a list, a tree and an outline give for one item. */
import { actorName, identityOf } from "./model/identity";
import type { Item, WorkerStamp } from "./model/item";
import { type RowOrigin, rowOriginOf } from "./model/origin";
import type { ItemState, ItemType, Severity } from "./model/vocab";

export interface ItemRow {
    ref: string;
    state: ItemState;
    type: ItemType;
    severity?: Severity;
    worker?: string;
    /** Who should do it (fields.assignee, w_vzmvwho2); the worker is who claimed it. */
    assignee?: string;
    title: string;
    project: string;
    slot?: string;
    /** The ref of its parent in the plan tree. */
    parent?: string;
    /** How many items hang directly under it: its children, and the members of a handoff. */
    children?: number;
    /** How many MRs, PRs or ADO items block it (fields.blockers, w_v164gb6b). */
    outsideBlockers?: number;
    /** Where an integration found it. */
    origin?: RowOrigin;
}

export function workerLabel(worker: WorkerStamp | undefined): string | undefined {
    if (worker === undefined) {
        return undefined;
    }

    // The owner is a person at a surface, not a session: "Owner · web", as the detail names it, never "web ?" (W1-21).
    if (identityOf(worker).ownerKind) {
        const who = worker.person?.name ?? "Owner";
        return worker.harness.length > 0 ? `${who} · ${worker.harness}` : who;
    }

    if (worker.kind === "connector") {
        return actorName(worker.harness);
    }

    const session = worker.sessionId ? worker.sessionId.slice(0, 8) : "?";
    return `${worker.harness} ${session}`;
}

export function toRow(item: Item, slot?: string): ItemRow {
    return {
        ref: item.id,
        state: item.state,
        type: item.type,
        ...(item.severity !== undefined ? { severity: item.severity } : {}),
        ...(item.worker !== undefined ? { worker: workerLabel(item.worker) } : {}),
        ...(item.fields.assignee !== undefined ? { assignee: item.fields.assignee } : {}),
        ...(item.fields.blockers !== undefined && item.fields.blockers.length > 0
            ? { outsideBlockers: item.fields.blockers.length }
            : {}),
        ...(item.fields.origin !== undefined ? { origin: rowOriginOf(item.fields.origin) } : {}),
        title: item.title,
        project: item.project,
        ...(slot !== undefined ? { slot } : {}),
    };
}

/** The number in a slot name ("t10" is 10); a slot with none sorts last. */
export function slotOrder(slot: string | undefined): number {
    const n = slot !== undefined ? Number.parseInt(slot.replace(/^\D+/, ""), 10) : Number.NaN;
    return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}
