/** The roles of an actor on one item, derived from rows: claims, posters, the plan tree and the handoffs. */
import { type IdentitySource, identityOf } from "../model/identity";
import type { Item } from "../model/item";
import type { Role } from "../model/vocab";
import type { StoreView } from "../store/view";

export interface RoleAsk {
    /** The actor's own session first; then the sessions of its lead (a T3 parent thread's session), as identity keys. */
    lineage: readonly string[];
    ownerKind: boolean;
    /** The actor's role evidence key: identityOf(actor).session. */
    sessionId: string | null;
}

/**
 * The roles question of an actor: its keys from identityOf, so two people cannot share a worker, poster or lead role
 * through an equal session id. The lineage holds raw session ids; an actor of a person keys them with its person.
 */
export function roleAskOf(actor: IdentitySource, lineage: readonly string[]): RoleAsk {
    const identity = identityOf(actor);
    const person = actor.person;
    return {
        lineage: person === undefined ? lineage : lineage.map((session) => `${person.id}/${session}`),
        ownerKind: identity.ownerKind,
        sessionId: identity.session,
    };
}

/** places "owner": a session is a lead only through a place that an owner gave the item, not one that a session gave. */
export function rolesOf(view: StoreView, item: Item, ask: RoleAsk, places: "all" | "owner" = "all"): Role[] {
    const roles = new Set<Role>();
    const self = ask.sessionId;

    if (ask.ownerKind) {
        roles.add("owner");
    }

    if (self !== null || ask.lineage.length > 0) {
        const evidence = view.roleEvidence(item.id, self, ask.lineage, places);

        if (evidence.worker) {
            roles.add("worker");
        }

        if (self !== null && identityOf(item.createdBy).session === self) {
            roles.add("poster");
        }

        if (evidence.lead) {
            roles.add("lead");
        }
    }

    return [...roles];
}
