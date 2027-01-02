import { OWNER_NAMES } from "../mentions";
import type { Actor } from "./item";

/** What identityOf reads of an actor: a journal actor, a claim's stamp and an item's worker all carry it. */
export type IdentitySource = Pick<Actor, "kind" | "harness" | "sessionId" | "person">;

/** The keys an actor is known by in the store. The ONE place that knows the owner is a singleton only while no person is set. */
export interface ActorIdentity {
    /** requests.principal: "person:<id>" (an agent: "person:<id>/<sessionId>"), else the session id or "<kind>:<harness>". */
    principal: string;
    /** watches.who: "@<handle>", else "owner" or the session id. */
    watcher: string;
    /** What "me" means as an assignee: the handle, else "owner" or the session id. */
    assignee: string | null;
    /** The names a mention of this actor uses: [handle, "me"], else OWNER_NAMES (an agent: its assignee). */
    names: readonly string[];
    /** A human's say on an item; a person's agent is not one. */
    ownerKind: boolean;
    /** The role evidence key: "<personId>/<sessionId>" for an actor of a person, else the session id. */
    session: string | null;
}

/** How the actor of an integration is stamped: "intake:meetings". */
export const INTAKE_ACTOR = "intake:";

/** Only the names that a capital first letter does not make right. */
const SPELLED: Readonly<Record<string, string>> = {
    "azure-devops": "Azure DevOps",
    github: "GitHub",
    gitlab: "GitLab",
    imessage: "iMessage",
};

/** An actor with no session by its name: "GitHub" or "Meetings" for an integration, else the harness word as it is ("tracker"). */
export function actorName(harness: string): string {
    if (!harness.startsWith(INTAKE_ACTOR)) {
        return harness;
    }

    const id = harness.slice(INTAKE_ACTOR.length);
    return SPELLED[id] ?? `${id.charAt(0).toUpperCase()}${id.slice(1).replaceAll("-", " ")}`;
}

/** Invariant, held by a test: for an actor without person every key equals the value the code computed before people. */
export function identityOf(actor: IdentitySource): ActorIdentity {
    const ownerKind = actor.kind === "owner";
    const person = actor.person;

    if (person === undefined) {
        const assignee = ownerKind ? "owner" : actor.sessionId;
        return {
            principal: actor.sessionId ?? `${actor.kind}:${actor.harness}`,
            watcher: ownerKind ? "owner" : (actor.sessionId ?? actor.harness),
            assignee,
            names: ownerKind ? OWNER_NAMES : [assignee ?? "-"],
            ownerKind,
            session: actor.sessionId,
        };
    }

    return {
        principal: ownerKind
            ? `person:${person.id}`
            : `person:${person.id}/${actor.sessionId ?? `${actor.kind}:${actor.harness}`}`,
        watcher: `@${person.handle}`,
        assignee: person.handle,
        names: [person.handle, "me"],
        ownerKind,
        session: actor.sessionId === null ? null : `${person.id}/${actor.sessionId}`,
    };
}
