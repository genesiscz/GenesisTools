/**
 * The bulk verbs: which selected items each one can act on, and the plan of a field edit across the selection (what
 * each item gets, and what takes it back). How the command menu asks the bulk bar to act is here too: the bar owns
 * the verbs, the questions and the notes; the menu lives in the shell, where no workspace props reach.
 */
import { parentOf } from "@app/work/ui/features/grid/rows";
import { VERB_FROM } from "@app/work/ui/lib/verbs";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { useEffect, useRef, useSyncExternalStore } from "react";

/**
 * The picked items that "Mark as duplicates" acts on: one with a picked row above it is left out. A tick on a parent
 * ticks the rows under it, so the person did not choose those, and marking them would drop them.
 */
export function mergeChoice(refs: Iterable<string>, outline: Iterable<Pick<OutlineNode, "ref" | "above">>): string[] {
    const picked = new Set(refs);
    const above = new Map<string, string>();

    for (const node of outline) {
        if (node.above !== null && !above.has(node.ref)) {
            above.set(node.ref, node.above);
        }
    }

    const underPicked = (ref: string): boolean => {
        // Two cached outlines can place two rows under each other, so a ref that was seen ends the walk.
        const seen = new Set([ref]);

        for (let up = above.get(ref); up !== undefined && !seen.has(up); up = above.get(up)) {
            seen.add(up);

            if (picked.has(up)) {
                return true;
            }
        }

        return false;
    };

    return [...picked].filter((ref) => !underPicked(ref));
}

export const BULK_VERBS = [
    "accept",
    "claim",
    "confirm",
    "finish",
    "reopen",
    "drop",
    "tag",
    "severity",
    "type",
    "due",
    "shift",
    "estimate",
    "for",
    "move",
    "link",
] as const;
export type BulkVerb = (typeof BULK_VERBS)[number];

export const BULK_VERB_LABEL: Record<BulkVerb, string> = {
    accept: "Accept",
    claim: "Claim",
    confirm: "Confirm",
    finish: "Finish",
    reopen: "Reopen",
    drop: "Drop",
    tag: "Tag",
    severity: "Set severity",
    type: "Set type",
    due: "Set due day",
    shift: "Shift dates",
    estimate: "Set estimate",
    for: "Set who it is for",
    move: "Move under",
    link: "Link to",
};

/** What each verb does, for its tooltip (W1-57): the words the Triage page used to be the only place for. */
export const BULK_VERB_DETAIL: Record<BulkVerb, string> = {
    accept: "Take a spotted item into the plan: it becomes open.",
    claim: "Start work on an open item: it becomes active and yours.",
    confirm: "Close an item an agent fixed and you checked: it becomes done.",
    finish: "Close the items as done, with one proof for all of them.",
    reopen: "Open closed items again, with the reason.",
    drop: "Close the items nobody will do, with one reason for all of them.",
    tag: "Add tags to the items, or take tags off them.",
    severity: "Give every item one severity, or clear it.",
    type: "Give every item one type.",
    due: "Give every item one due day, or clear it.",
    shift: "Move the start and due days of every item by a number of days.",
    estimate: "Give every item one estimate in hours, or clear it.",
    for: "Say who every item is for.",
    move: "Put every item under one parent.",
    link: "Link every item to one item: related, blocks it, a duplicate, a recheck or a follow-up of it.",
};

/** The verbs that change the state; the others edit fields. */
export const STATE_BULK_VERBS = ["accept", "claim", "confirm", "finish", "reopen", "drop"] as const;
export type StateBulkVerb = (typeof STATE_BULK_VERBS)[number];

export function isStateBulkVerb(verb: BulkVerb): verb is StateBulkVerb {
    return STATE_BULK_VERBS.some((one) => one === verb);
}

/** True when the verb can act on this item: a state verb only from the states the store takes it from. */
export function bulkApplies(verb: BulkVerb, node: Pick<OutlineNode, "state" | "type" | "via">): boolean {
    if (node.type === "project") {
        return false;
    }

    if (isStateBulkVerb(verb)) {
        const from: readonly string[] = VERB_FROM[verb];
        return from.includes(node.state);
    }

    return verb !== "move" || node.via !== "member";
}

/** One field edit of the selection. */
export type FieldEdit =
    | { field: "severity"; value: string | null }
    | { field: "type"; value: string }
    | { field: "due"; value: string | null }
    | { field: "estimate"; value: number | null }
    | { field: "for"; value: string }
    | { field: "parent"; value: string | null }
    | { field: "shift"; days: number };

export interface EditStep {
    ref: string;
    project: string;
    params: Record<string, unknown>;
    /** The params that put the item back as it was. */
    inverse: Record<string, unknown>;
}

function shiftDay(day: string, days: number): string {
    const [year, month, date] = day.split("-").map(Number);
    const next = new Date(year, month - 1, date + days);
    return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
}

/**
 * The edits a field change makes on the selection: one per item whose value differs, each with its inverse. An item
 * that has the value already is left out, so the count is the number that changes.
 */
export function planEdits(edit: FieldEdit, nodes: readonly OutlineNode[]): EditStep[] {
    const steps: EditStep[] = [];

    for (const node of nodes) {
        if (node.type === "project") {
            continue;
        }

        const step = (params: Record<string, unknown>, inverse: Record<string, unknown>): void => {
            steps.push({
                ref: node.ref,
                project: node.project,
                params: { ref: node.ref, ...params },
                inverse: { ref: node.ref, ...inverse },
            });
        };

        switch (edit.field) {
            case "severity":
                if ((node.severity ?? null) !== edit.value) {
                    step({ severity: edit.value }, { severity: node.severity ?? null });
                }
                break;
            case "type":
                if (node.type !== edit.value) {
                    step({ type: edit.value }, { type: node.type });
                }
                break;
            case "due":
                if ((node.due ?? null) !== edit.value) {
                    step({ due: edit.value }, { due: node.due ?? null });
                }
                break;
            case "estimate":
                if ((node.estimate ?? null) !== edit.value) {
                    step({ estimate: edit.value }, { estimate: node.estimate ?? null });
                }
                break;
            case "for":
                if ((node.for ?? "") !== edit.value) {
                    step({ for: edit.value }, { for: node.for ?? "" });
                }
                break;
            case "parent":
                if (node.via !== "member" && (parentOf(node) ?? null) !== edit.value && node.ref !== edit.value) {
                    step({ parent: edit.value }, { parent: parentOf(node) ?? null });
                }
                break;
            case "shift": {
                if (edit.days === 0 || (node.start === undefined && node.due === undefined)) {
                    break;
                }

                const params: Record<string, unknown> = {};
                const inverse: Record<string, unknown> = {};

                if (node.start !== undefined) {
                    params.start = shiftDay(node.start, edit.days);
                    inverse.start = node.start;
                }

                if (node.due !== undefined) {
                    params.due = shiftDay(node.due, edit.days);
                    inverse.due = node.due;
                }

                step(params, inverse);
                break;
            }
        }
    }

    return steps;
}

/** One write of a bulk action; the writes of one action go to the store together, in one batch call per project. */
export interface BulkCall {
    project: string;
    method: string;
    params: Record<string, unknown>;
}

/** The calls in their order, one group per project: the web door writes a batch as the owner of one project. */
export function callsByProject(calls: readonly BulkCall[]): [string, BulkCall[]][] {
    const groups = new Map<string, BulkCall[]>();

    for (const call of calls) {
        const group = groups.get(call.project);

        if (group === undefined) {
            groups.set(call.project, [call]);
        } else {
            group.push(call);
        }
    }

    return [...groups];
}

/** How many calls of a refused batch the store ran before the one that failed: "Call 3 (edit) failed" ran 2. */
export function batchDone(diagnostics: readonly { code: string; message: string }[]): number {
    const stop = diagnostics.find((diagnostic) => diagnostic.code === "BATCH_STOPPED");
    const at = stop === undefined ? undefined : /^Call (\d+) /.exec(stop.message)?.[1];
    return at === undefined ? 0 : Math.max(0, Number(at) - 1);
}

/** The write that takes a state verb back on one item; a reopen has none in the store. */
export function stateInverse(
    verb: "claim" | "finish" | "reopen",
    ref: string
): Pick<BulkCall, "method" | "params"> | undefined {
    if (verb === "claim") {
        return { method: "release", params: { ref } };
    }

    if (verb === "finish") {
        // The store has no way back to done: a reopen is the inverse it has, as for one item.
        return { method: "reopen", params: { ref, why: "Undone in the dashboard.", deliver: "never" } };
    }

    return undefined;
}

const handlers = new Set<(verb: BulkVerb) => void>();
const watchers = new Set<() => void>();

function changed(): void {
    for (const notify of watchers) {
        notify();
    }
}

function subscribe(notify: () => void): () => void {
    watchers.add(notify);
    return () => watchers.delete(notify);
}

/** Asks the mounted bulk bar to run a verb on the selection. False when no bar is mounted. */
export function requestBulk(verb: BulkVerb): boolean {
    for (const handle of handlers) {
        handle(verb);
    }

    return handlers.size > 0;
}

/** Registers the bar that runs the verbs. One workspace mounts one bar. */
export function useBulkHandler(handler: (verb: BulkVerb) => void): void {
    const latest = useRef(handler);
    latest.current = handler;

    useEffect(() => {
        const handle = (verb: BulkVerb): void => latest.current(verb);
        handlers.add(handle);
        changed();

        return () => {
            handlers.delete(handle);
            changed();
        };
    }, []);
}

/** True while a bulk bar is mounted, so the menu offers the verbs only where they can run. */
export function useBulkReady(): boolean {
    return useSyncExternalStore(
        subscribe,
        () => handlers.size > 0,
        () => false
    );
}

/**
 * What a batch that stopped part way did, by ref: the writes that went through, the one the store refused and the
 * ones it never got. The writes run project by project, and `done` counts from the start of that order.
 */
export function partialWords(calls: readonly BulkCall[], done: number): string {
    const refs = callsByProject(calls).flatMap(([, group]) => group.map((call) => String(call.params.ref)));
    const parts: [string, string[]][] = [
        ["Done", refs.slice(0, done)],
        ["Refused", refs.slice(done, done + 1)],
        ["Not tried", refs.slice(done + 1)],
    ];

    return parts.flatMap(([word, list]) => (list.length === 0 ? [] : [`${word}: ${list.join(", ")}.`])).join(" ");
}
