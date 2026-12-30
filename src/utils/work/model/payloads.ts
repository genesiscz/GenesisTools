import type { Pairing } from "../connectors/types";
import type { DeliveryReceipt } from "../ports";
import type { ReminderId, TriggerDef } from "../triggers/types";
import type { ItemFields, ItemFieldsPatch, Pointer } from "./item";
import type { ItemState, ItemType, LogResult, RefKind, Severity } from "./vocab";

/** The fields a `created` change carries; the id, the actor and the time come from the change itself. */
export interface CreatedPayload {
    type: ItemType;
    state: ItemState;
    project: string;
    title: string;
    body?: string;
    acceptance?: string;
    severity?: Severity;
    for?: string;
    tags: string[];
    fields: ItemFields;
}

/** A partial update. `null` clears an optional field. */
export interface ItemPatch {
    type?: ItemType;
    title?: string;
    body?: string | null;
    acceptance?: string | null;
    severity?: Severity | null;
    for?: string | null;
    project?: string;
    tags?: string[];
    fields?: ItemFieldsPatch;
}

export interface EditedPayload {
    set: ItemPatch;
    /** True when the shadow ingest corrected a row to the old read model. */
    reconcile?: boolean;
}

export interface MovedPayload {
    from: ItemState;
    to: ItemState;
    why?: string;
    /** What the owner checked at a confirm (w_fqri4tt1). */
    note?: string;
    proof?: { text: string; commits?: string[] };
    reconcile?: boolean;
}

/** A new place in the manual order. It is no edit: the item keeps its revision and its update time. */
export interface RankedPayload {
    rank: string;
    /**
     * The rank before a re-rank of a crowded spot carried the item along. It keeps its place among its neighbours, so
     * a move that names the old rank (`ifRank`) is not stale.
     */
    spreadFrom?: string;
}

export interface CommentedPayload {
    text: string;
    /** The people it names, lower case, each once ("owner", a session title as a mention holds it). */
    mentions?: string[];
}

/** `comment` is the seq of the `commented` change, the comment's id. */
export interface CommentEditedPayload {
    comment: number;
    text: string;
    previous: string;
    /** The people the new text names. */
    mentions?: string[];
}

export interface CommentDeletedPayload {
    comment: number;
    previous: string;
}

/** `finish` is the seq of the `moved` change whose proof changed: the item's newest finish. */
export interface ProofEditedPayload {
    finish: number;
    text: string;
    previous: string;
}

export interface LinkPayload {
    kind: RefKind;
    to: string;
    slot?: string;
}

export interface PointedPayload {
    pointer: Pointer;
}

export interface UnpointedPayload {
    pointer: Pick<Pointer, "kind" | "target">;
}

/**
 * A release. Empty when a session gives back its own claim; the owner who frees an item held by other sessions (a gone
 * one, M3-11) names the claims it ends.
 */
export interface ReleasedPayload {
    sessions?: string[];
}

export interface LoggedPayload {
    result: LogResult;
    note?: string;
    measured?: string;
    /** The hours this attempt took; the outline sums them into `hours.spent`. */
    hours?: number;
}

export interface DeliveredPayload {
    key: string;
    receipt: DeliveryReceipt;
}

export interface PairedPayload {
    pairing: Pairing;
}

export interface UnpairedPayload {
    connector: string;
}

/** A trigger fired. `set` is the patch it applied, as an `edited` change carries it; it removes the trigger itself. */
export interface TriggeredPayload {
    trigger: TriggerDef;
    event: string;
    text: string;
    url?: string;
    set: ItemPatch;
}

/** A reminder was told (w_q6oyrv10): the journal row is the only "told" fact of its reminder and key. */
export interface RemindedPayload {
    reminder: ReminderId;
    key: string;
    text: string;
}
