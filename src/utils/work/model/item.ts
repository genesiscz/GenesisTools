import type { CallerHost } from "@genesiscz/utils/agent/identity/types";
import type { TriggerDef } from "../triggers/types";
import type { Origin } from "./origin";
import type { ItemState, ItemType, RefKind, Severity, WaitKind } from "./vocab";

/** "h_fd9bxv3z" (a handoff), "h_fd9bxv3z:t5" (born in a handoff, kept for good), "w_k3m9x2qa" (new). */
export type ItemId = string & { readonly __brand: "ItemId" };

export function asItemId(value: string): ItemId {
    return value as ItemId;
}

/** Whom an item waits for, and for what. One wait per item: two parties are two items or a blocks link. */
export interface WaitingFor {
    /** A person, a role or a team as typed ("UX", "alice", "backend team"); matched without case. */
    who: string;
    what: WaitKind;
    note?: string;
    /** What it waits on, as a URL: the MR or PR of a review, the pipeline of a deploy. */
    link?: string;
    /** Set by the store when the wait starts or its who or what changes; a caller never sends it. */
    since: string;
    // Snooze (w_5ijkz4x5).
    /**
     * The local day (YYYY-MM-DD) or minute (YYYY-MM-DDTHH:mm) a snooze ends: the lists leave the item out until then,
     * and the date trigger made with it clears the wait. Only `snooze` sets it; a new who or what drops it.
     */
    until?: string;
    /** When the owner last reminded the person. Only `reminded` sets it; a new who or what drops it. */
    remindedAt?: string;
}

/** The wait as a list row, an outline node and the facets carry it: no note. */
export type WaitingRow = Pick<WaitingFor, "who" | "what" | "since" | "link" | "until">;

export function waitingRowOf(wait: WaitingFor | undefined): WaitingRow | undefined {
    if (wait === undefined) {
        return undefined;
    }

    return {
        who: wait.who,
        what: wait.what,
        since: wait.since,
        ...(wait.link !== undefined ? { link: wait.link } : {}),
        ...(wait.until !== undefined ? { until: wait.until } : {}),
    };
}

// Outside blockers (w_v164gb6b).
/** Something outside the store that blocks an item: an MR, a PR or an ADO item. READY leaves the item out meanwhile. */
export interface OutsideBlocker {
    /** "b<n>": n is the item's revision once it holds the blocker, so an id is never reused. */
    id: string;
    /** The trigger kind that read the target; absent when no kind reads it, and then only unblock clears it. */
    kind?: string;
    /** The kind's canonical form of it (a web URL), or the text as given when no kind reads it. */
    target: string;
    /** The kind's short name of it ("group/project!17", "owner/repo#42", "#1234"), or the target. */
    label: string;
    note?: string;
    /** The ids of the triggers (fields.triggers, effect note) whose firing clears it: one per event. */
    triggers: string[];
    addedTs: string;
}

/** How to verify that an item can be closed. */
export interface CloseCheck {
    /** How to verify the item can be closed, markdown. */
    text: string;
    /** Shell text that verifies it. Only the CLI runs it, on a TTY. */
    command?: string;
}

export interface ItemFields {
    where?: string;
    why?: string;
    userSees?: string;
    cost?: string;
    measured?: string;
    existedBefore?: boolean;
    production?: boolean;
    remind?: { at: string; label?: string }[];
    /** Planning dates as YYYY-MM-DD; a reminder of a todo stays in `remind`. */
    start?: string;
    due?: string;
    /** Hours. */
    estimate?: number;
    waitingFor?: WaitingFor;
    closeCheck?: CloseCheck;
    /** One-shot triggers; each leaves the item in the change that fires it. */
    triggers?: TriggerDef[];
    // Assignee (w_vzmvwho2).
    /**
     * Who should do it, as typed: a person, a role or a team ("alice", "UX"), "owner", or a session id. The worker is
     * who claimed it last; an assignee is known before anyone claims it. Matched without case.
     */
    assignee?: string;
    // Outside blockers (w_v164gb6b).
    /** MRs, PRs and ADO items that block it; each leaves when its trigger fires or on unblock. */
    blockers?: OutsideBlocker[];
    /** Where an integration found it. Only `take-in` writes it, once. */
    origin?: Origin;
}

/** The plan of an item: the days it starts and is due, and its hours. */
export type ItemPlan = Pick<ItemFields, "start" | "due" | "estimate">;

/** A patch of the field bag; `null` clears a field. */
export type ItemFieldsPatch = { [K in keyof ItemFields]?: ItemFields[K] | null };

/**
 * The fields that only their own params or verbs write (the wait, the close check, triggers, outside blockers, the
 * origin), since each keeps other state in step: a wait its since and the triggers it armed. A command's plain field bag
 * omits them.
 */
export const OWNED_FIELDS = ["waitingFor", "closeCheck", "triggers", "blockers", "origin"] as const;
export type OwnedField = (typeof OWNED_FIELDS)[number];
export type PlainFields = Omit<ItemFields, OwnedField>;
export type PlainFieldsPatch = Omit<ItemFieldsPatch, OwnedField>;

/** The bag without the owned fields, for a caller that reached the store without its types (JSON, a cast). */
export function plainFields<T extends PlainFields | PlainFieldsPatch>(fields: T | undefined): T {
    const out: Record<string, unknown> = { ...fields };

    for (const key of OWNED_FIELDS) {
        delete out[key];
    }

    return out as T;
}

export function mergeFields(fields: ItemFields, patch: ItemFieldsPatch | undefined): ItemFields {
    const out: Record<string, unknown> = { ...fields };

    for (const [key, value] of Object.entries(patch ?? {})) {
        if (value === null) {
            delete out[key];
        } else if (value !== undefined) {
            out[key] = value;
        }
    }

    return out as ItemFields;
}

export const FIELD_NAMES = [
    "where",
    "why",
    "userSees",
    "cost",
    "measured",
    "existedBefore",
    "production",
    "remind",
    "start",
    "due",
    "estimate",
    "waitingFor",
    "closeCheck",
] as const satisfies readonly (keyof ItemFields)[];

/** A snapshot of `whoIsCalling` with the facets cwd, git, title, model, host. */
export interface Actor {
    kind: "agent" | "owner" | "connector" | "legacy";
    harness: string;
    sessionId: string | null;
    sessionTitle: string | null;
    model: string | null;
    host: CallerHost | null;
    subagentId: string | null;
    project: string | null;
    repoRoot: string | null;
    branch: string | null;
    commitSha: string | null;
    /** The person of a store with people. Absent: a store without people (every Mac today). */
    person?: PersonStamp;
}

/** What a journal row keeps of a person. */
export interface PersonStamp {
    id: string;
    handle: string;
    name: string;
}

export type WorkerStamp = Pick<Actor, "kind" | "harness" | "sessionId" | "sessionTitle" | "model" | "host" | "person">;

export function stampOf(actor: Actor): WorkerStamp {
    return {
        kind: actor.kind,
        harness: actor.harness,
        sessionId: actor.sessionId,
        sessionTitle: actor.sessionTitle,
        model: actor.model,
        host: actor.host,
        ...(actor.person !== undefined ? { person: actor.person } : {}),
    };
}

export interface Item {
    id: ItemId;
    type: ItemType;
    state: ItemState;
    project: string;
    rev: number;
    title: string;
    body?: string;
    acceptance?: string;
    severity?: Severity;
    for?: string;
    tags: string[];
    fields: ItemFields;
    /** The last actor that claimed or finished it; no agent types it. */
    worker?: WorkerStamp;
    createdBy: Actor;
    createdTs: string;
    updatedTs: string;
    closedTs?: string;
    /** Its place in the one manual order (`model/rank.ts`); absent only on a row an older build made. */
    rank?: string;
}

/** `parent`: at most one per item (the plan tree). `member`: handoff → item, with a slot ("t5"); many per item. */
export interface Reference {
    from: ItemId;
    kind: RefKind;
    to: ItemId;
    slot?: string;
    by: WorkerStamp;
    ts: string;
}

/** Item → a thing outside the store: "pr:owner/repo#42", "commit:abc1234", "file:src/x.ts:42", "decision:…". */
export interface Pointer {
    kind: string;
    target: string;
    meta?: Record<string, string>;
}

/** One live or past claim of an item (a handoff claim of the old store lands here too). */
export interface Claim {
    item: ItemId;
    by: WorkerStamp;
    ts: string;
    active: boolean;
}
