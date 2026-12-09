/**
 * The verbs that change the state of an item, as the browser needs them: the state each one leads to, the states it
 * starts from, the order and the words. A copy of the store's TRANSITIONS (src/utils/work/store/decide.ts), because
 * the browser must not load the store. The store still judges every write, so a stale copy shows a refusal, never a
 * wrong state.
 */
import type { WorkMethodName } from "@genesiscz/utils/work/api";
import type { ItemState } from "@genesiscz/utils/work/model/vocab";

/** The state an item has after each verb. */
export const VERB_STATE = {
    accept: "open",
    claim: "active",
    release: "open",
    finish: "done",
    confirm: "done",
    drop: "dropped",
    reopen: "reopened",
} as const satisfies Partial<Record<WorkMethodName, ItemState>>;

export type StateVerb = keyof typeof VERB_STATE;

/**
 * The states each verb starts from. A fixed item waits for the owner, so it offers the confirm (which keeps the
 * agent's proof) and not a second finish.
 */
export const VERB_FROM: Record<StateVerb, readonly ItemState[]> = {
    accept: ["spotted"],
    claim: ["open", "reopened"],
    release: ["active"],
    finish: ["spotted", "open", "active", "reopened"],
    confirm: ["fixed"],
    drop: ["spotted", "open", "active", "reopened", "fixed"],
    reopen: ["done", "dropped", "fixed"],
};

export const VERB_ORDER: readonly StateVerb[] = ["accept", "claim", "release", "finish", "confirm", "drop", "reopen"];

const VERB_LABEL: Record<StateVerb, string> = {
    accept: "Accept",
    claim: "Claim",
    release: "Release",
    finish: "Finish",
    confirm: "Confirm",
    drop: "Drop",
    reopen: "Reopen",
};

/** The verbs the state of an item allows, in the order a control shows them. */
export function allowedVerbs(state: string): StateVerb[] {
    return VERB_ORDER.filter((verb) => {
        const from: readonly string[] = VERB_FROM[verb];
        return from.includes(state);
    });
}

/** The word on a verb's button. A reopen of a fixed item is the owner's "no" to the fix. */
export function verbLabel(verb: StateVerb, from?: string): string {
    return verb === "reopen" && from === "fixed" ? "Reject" : VERB_LABEL[verb];
}
