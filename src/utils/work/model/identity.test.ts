import { describe, expect, test } from "bun:test";
import { roleAskOf } from "../rules/roles";
import { actorName, identityOf } from "./identity";
import type { Actor, PersonStamp } from "./item";

function actor(patch: Partial<Actor>): Actor {
    return {
        kind: "agent",
        harness: "claude",
        sessionId: null,
        sessionTitle: null,
        model: null,
        host: null,
        subagentId: null,
        project: null,
        repoRoot: null,
        branch: null,
        commitSha: null,
        ...patch,
    };
}

const dana: PersonStamp = { id: "p_dana0001", handle: "dana", name: "Dana" };
const alice: PersonStamp = { id: "p_alice001", handle: "alice", name: "Alice" };

test("an integration is named as its maker writes it, and any other harness as it is", () => {
    expect(
        ["intake:github", "intake:azure-devops", "intake:mail", "intake:some-tool", "tracker"].map(actorName)
    ).toEqual(["GitHub", "Azure DevOps", "Mail", "Some tool", "tracker"]);
});

describe("identityOf", () => {
    test("an actor without person gives the values of a store without people", () => {
        expect(identityOf(actor({ kind: "owner", harness: "web" }))).toEqual({
            principal: "owner:web",
            watcher: "owner",
            assignee: "owner",
            names: ["owner", "me"],
            ownerKind: true,
            session: null,
        });
        expect(identityOf(actor({ sessionId: "s-1" }))).toEqual({
            principal: "s-1",
            watcher: "s-1",
            assignee: "s-1",
            names: ["s-1"],
            ownerKind: false,
            session: "s-1",
        });
        expect(identityOf(actor({ kind: "connector", harness: "ado" }))).toEqual({
            principal: "connector:ado",
            watcher: "ado",
            assignee: null,
            names: ["-"],
            ownerKind: false,
            session: null,
        });
    });

    test("an actor with a person gives the keys of the person", () => {
        expect(identityOf(actor({ kind: "owner", harness: "web", person: dana }))).toEqual({
            principal: "person:p_dana0001",
            watcher: "@dana",
            assignee: "dana",
            names: ["dana", "me"],
            ownerKind: true,
            session: null,
        });
        expect(identityOf(actor({ sessionId: "s-1", person: dana }))).toEqual({
            principal: "person:p_dana0001/s-1",
            watcher: "@dana",
            assignee: "dana",
            names: ["dana", "me"],
            ownerKind: false,
            session: "p_dana0001/s-1",
        });
    });

    test("the agents of two people with one session id get different keys", () => {
        const ofDana = identityOf(actor({ sessionId: "s-same", person: dana }));
        const ofAlice = identityOf(actor({ sessionId: "s-same", person: alice }));
        expect(ofDana.session).not.toBe(ofAlice.session);
        expect(ofDana.principal).not.toBe(ofAlice.principal);
        expect(roleAskOf(actor({ sessionId: "s-same", person: alice }), ["s-same", "s-lead"])).toEqual({
            lineage: ["p_alice001/s-same", "p_alice001/s-lead"],
            ownerKind: false,
            sessionId: "p_alice001/s-same",
        });
        expect(roleAskOf(actor({ sessionId: "s-same" }), ["s-same"])).toEqual({
            lineage: ["s-same"],
            ownerKind: false,
            sessionId: "s-same",
        });
    });
});
