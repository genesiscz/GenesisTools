import type { Actor, ItemId } from "./item";

/** The journal row, the mirror line and the work log are this one type. */
export type ChangeKind =
    | "created"
    | "edited"
    | "moved"
    | "claimed"
    | "released"
    | "commented"
    /** A comment's text changed; the payload keeps the text it had. */
    | "comment-edited"
    /** A comment was taken back; the payload keeps the text it had, and `show` no longer shows it. */
    | "comment-deleted"
    /** The proof of a finish changed (ProofEditedPayload); the payload keeps the text it had. */
    | "proof-edited"
    | "linked"
    | "unlinked"
    | "pointed"
    /** A pointer was taken off; the payload names its kind and target. */
    | "unpointed"
    | "logged"
    | "delivered"
    | "paired"
    | "unpaired"
    | "ranked"
    /** A trigger fired: the payload names it and carries the patch it applied (TriggeredPayload). */
    | "triggered"
    /** The triggers run told a reminder (RemindedPayload): it changes nothing on the item and keeps its revision. */
    | "reminded";

export type ChangeOrigin = { via: "local" } | { via: "legacy"; uid: string } | { via: "connector"; id: string };

/** One fact of the preflight context, with how it was found (P4 fills these). */
export interface ContextStampFact {
    path: string;
    value: string;
    method: "given" | "read" | "inferred";
    source: string;
}

export interface ContextStamp {
    facts: ContextStampFact[];
}

export interface Change {
    seq: number;
    v: 1;
    ts: string;
    item: ItemId;
    actor: Actor;
    kind: ChangeKind;
    payload: unknown;
    origin: ChangeOrigin;
    request?: string;
    stamp?: ContextStamp;
}

export type NewChange = Omit<Change, "seq">;
