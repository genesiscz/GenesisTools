import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { claimedHandoffTree, handoffClaimantIds } from "@genesiscz/utils/work/claimed-handoffs";
import { gatherContext } from "@genesiscz/utils/work/context";
import type { Caller } from "@genesiscz/utils/work/door";
import { CAPABILITIES } from "@genesiscz/utils/work/hosting/needs";
import { addPerson, admittedOf, listPeople, setPerson } from "@genesiscz/utils/work/people/store";
import type { Access, PersonId } from "@genesiscz/utils/work/people/types";
import { projectRuleLoader } from "@genesiscz/utils/work/rules/load";
import { type WorkContext, type WorkPorts, write } from "@genesiscz/utils/work/service";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { claimKeyOf, sqlView } from "@genesiscz/utils/work/store/view";
import { actorOf } from "../adapters/actor";
import { peoplePort } from "../adapters/people";
import { connectorsFor } from "../connectors";
import { callWorkHere, depositWorkHere } from "../doors/service";
import { HOSTS, hostHere, PORT_NEEDS, portPresent, workServerConfigPath } from "./index";
import { macHost } from "./mac";
import { serverHost } from "./server";

const revoked: string[] = [];
const devices = {
    revokeSubject: async (subject: string) => {
        revoked.push(subject);
        return 1;
    },
};
// A server with a vault key; the test of a server without one passes no answer and sets the environment.
const server = serverHost({ devices, url: "https://work.example.com", vault: true });
const PROJECT = "TestProj";
let db: Database;
const ids: Record<string, PersonId> = {};

/** The test preload points the home at a temp folder, so this is a temp store. */
beforeAll(() => {
    db = openWorkDb();
    const now = "2026-12-17T08:00:00.000Z";
    const people: [string, Access][] = [
        ["dana", "admin"],
        ["alice", "reader"],
    ];

    for (const [handle, access] of people) {
        ids[handle] = addPerson(db, { handle, name: handle, access, now }).id;
    }
});

afterAll(() => db.close());

function personCaller(handle: string, kind: "agent" | "owner"): Caller {
    const admitted = admittedOf(db, { id: `dev-${handle}`, subject: ids[handle] });

    if (admitted === null) {
        throw new Error(`no person ${handle}`);
    }

    return {
        kind: "person",
        admitted,
        project: PROJECT,
        claims: {
            kind,
            harness: kind === "agent" ? "claude-code" : "web",
            sessionId: kind === "agent" ? "sess-1" : null,
            sessionTitle: null,
            model: null,
            host: null,
            subagentId: null,
            branch: null,
            commitSha: null,
        },
    };
}

const codes = (reply: { diagnostics: { code: string }[] }) => reply.diagnostics.map((d) => d.code);

/** An agent of a person in one session, with the lead sessions it claims. */
function agentCaller(handle: string, sessionId: string, lineage?: string[]): Caller {
    const caller = personCaller(handle, "agent");

    if (caller.kind !== "person") {
        throw new Error("a person caller");
    }

    return { ...caller, claims: { ...caller.claims, sessionId, ...(lineage !== undefined ? { lineage } : {}) } };
}

async function addedOnServer(caller: Caller, params: Record<string, unknown>): Promise<string> {
    const reply = await callWorkHere("add", params, { caller, host: server });

    if (!reply.ok) {
        throw new Error(codes(reply).join(", "));
    }

    return (reply.data as { items: { id: string }[] }).items[0].id;
}

function memberSlot(handoff: string, item: string): string | null {
    return (
        db
            .query<{ slot: string | null }, [string, string]>(
                "SELECT slot FROM refs WHERE kind = 'member' AND from_id = ? AND to_id = ?"
            )
            .get(handoff, item)?.slot ?? null
    );
}

describe("the server host", () => {
    test("add by a person writes a change row that carries the person", async () => {
        const reply = await callWorkHere(
            "add",
            { title: "Shared", type: "task" },
            { caller: personCaller("dana", "owner"), host: server }
        );
        if (!reply.ok) {
            throw new Error(codes(reply).join(", "));
        }

        const id = (reply.data as { items: { id: string }[] }).items[0].id;
        const row = db.query<{ actor: string }, [string]>("SELECT actor FROM changes WHERE item = ?").get(id);
        const actor = SafeJSON.parse(row?.actor ?? "{}") as { person?: { handle: string }; repoRoot: string | null };
        expect(actor.person?.handle).toBe("dana");
        expect(actor.repoRoot).toBeNull();
    });

    test("machineSet has no machine; a reader may not add", async () => {
        const dana = personCaller("dana", "owner");
        expect(
            codes(await callWorkHere("machineSet", { path: "prefix", value: "x" }, { caller: dana, host: server }))
        ).toEqual(["NO_CAPABILITY"]);
        expect(
            codes(await callWorkHere("add", { title: "x" }, { caller: personCaller("alice", "owner"), host: server }))
        ).toEqual(["NO_ACCESS"]);
    });

    test("spot by an agent of a person adds an item, with an empty context", async () => {
        const reply = await callWorkHere(
            "spot",
            { title: "seen on the server", type: "bug" },
            { caller: personCaller("dana", "agent"), host: server }
        );
        expect(reply.ok).toBe(true);
        expect(
            await server.context({ actor: actorOf(personCaller("dana", "agent")).actor, db, network: false })
        ).toEqual({
            current: {},
            candidates: [],
        });
    });

    test("people lists the store's people, and a revoke ends the person's devices", async () => {
        const listed = await callWorkHere("people", {}, { caller: personCaller("alice", "owner"), host: server });
        expect(listed.ok).toBe(true);
        const port = peoplePort(db, { devices });
        const bob = port.add({ handle: "bob", name: "Bob", access: "member" });
        expect(await port.set(bob.id, { revoked: true })).toMatchObject({ handle: "bob" });
        expect(revoked).toEqual([bob.id]);
        expect(listPeople(db).find((p) => p.id === bob.id)?.revokedTs).not.toBeNull();
    });

    test("a deposit is for a person with admin access, never an agent of one", async () => {
        const slot = {
            kind: "connector-api-token",
            connector: "tracker",
            project: PROJECT,
            baseUrl: "https://t.example.com",
        } as const;
        expect(
            codes(await depositWorkHere(slot, "s", { caller: personCaller("alice", "owner"), host: server }))
        ).toEqual(["NO_ACCESS"]);
        expect(
            codes(await depositWorkHere(slot, "s", { caller: personCaller("dana", "agent"), host: server }))
        ).toEqual(["HUMAN_ONLY"]);
    });
});

describe("the claim key of an agent of a person", () => {
    async function added(caller: Caller, params: Record<string, unknown>): Promise<string> {
        const reply = await callWorkHere("add", params, { caller, host: server });

        if (!reply.ok) {
            throw new Error(codes(reply).join(", "));
        }

        return (reply.data as { items: { id: string }[] }).items[0].id;
    }

    test("the preflight context finds the claim by the bare session id", async () => {
        const agent = personCaller("dana", "agent");
        const id = await added(agent, { title: "A task", type: "task" });
        const claimed = await callWorkHere("claim", { ref: id }, { caller: agent, host: server });
        expect({ ok: claimed.ok, codes: codes(claimed) }).toEqual({ ok: true, codes: [] });

        const { actor } = actorOf(agent);
        const report = await gatherContext({
            actor,
            lineage: ["sess-1"],
            branch: null,
            head: null,
            originUrl: null,
            network: false,
            db,
            bindings: [],
        });
        expect([report.current.handoff, ...report.candidates].map((fact) => fact?.value)).toContain(id);
    });

    test("the widget finds a handoff claim of a person's agent by the bare session id", async () => {
        const agent = personCaller("dana", "agent");
        const id = await added(agent, { title: "A handoff", type: "handoff" });
        const { actor } = actorOf(agent);
        // The claim row as the old log writes it on a Mac: keyed by claimKeyOf, the bare session id inside `by`.
        db.query("INSERT INTO claims (item, session_id, by, ts, active) VALUES (?, ?, ?, ?, 1)").run(
            id,
            claimKeyOf(actor),
            SafeJSON.stringify(actor),
            "2026-12-17T08:00:00.000Z"
        );
        expect(handoffClaimantIds(db)).toContain("sess-1");
        const tree = claimedHandoffTree(db, new Set(["sess-1"])).find((handoff) => handoff.id === id);
        expect(tree?.claimants.map((claimant) => claimant.sessionId)).toEqual(["sess-1"]);
    });
});

describe("handoffs on a server host, which has no old handoff log", () => {
    test("a finished handoff takes no new task", async () => {
        const dana = personCaller("dana", "owner");
        const handoff = await addedOnServer(dana, { title: "Finished handoff", type: "handoff" });
        const dropped = await callWorkHere(
            "drop",
            { refs: [handoff], why: "done with it" },
            { caller: dana, host: server }
        );
        expect({ ok: dropped.ok, codes: codes(dropped) }).toEqual({ ok: true, codes: [] });

        const late = await callWorkHere(
            "add",
            { title: "Late task", type: "task", under: handoff },
            { caller: dana, host: server }
        );
        expect(codes(late)).toContain("BAD_TRANSITION");
    });

    test("a call is judged by the person's access now, not by the one the caller was admitted with", async () => {
        const now = "2026-12-17T08:00:00.000Z";
        ids.carol = addPerson(db, { handle: "carol", name: "carol", access: "admin", now }).id;
        const carol = personCaller("carol", "owner");
        setPerson(db, ids.carol, { access: "reader", now });
        const demoted = await callWorkHere("peopleAdd", { handle: "erin" }, { caller: carol, host: server });
        expect(codes(demoted)).toContain("NO_ACCESS");

        setPerson(db, ids.carol, { revoked: true, now });
        const gone = await callWorkHere("list", {}, { caller: carol, host: server });
        expect(codes(gone)).toContain("NO_ACCESS");
        expect(listPeople(db).map((person) => person.handle)).not.toContain("erin");
    });

    test("a person claims a handoff member, ticks it and comments on it, and reads them back", async () => {
        const dana = personCaller("dana", "owner");
        const agent = agentCaller("dana", "member-worker");
        const handoff = await addedOnServer(dana, { title: "Shared handoff", type: "handoff" });
        const member = await addedOnServer(dana, { title: "Member task", type: "task", under: handoff });
        expect(memberSlot(handoff, member)).toBe("t1");
        // A handoff added in the store has the handoff prefix, so its slot reference names the member.
        expect(handoff).toMatch(/^h_[a-z0-9]+$/);
        expect<string | undefined>(sqlView(db).resolve(`${handoff}:t1`)?.item.id).toBe(member);

        // addMember passes the gate of a server host: it needs no old handoff log.
        const extra = await addedOnServer(dana, { title: "Extra task", type: "task" });
        const joined = await callWorkHere("addMember", { refs: [extra], to: handoff }, { caller: dana, host: server });
        expect({ ok: joined.ok, codes: codes(joined) }).toEqual({ ok: true, codes: [] });
        expect(memberSlot(handoff, extra)).toBe("t2");

        const claimed = await callWorkHere("claim", { ref: member }, { caller: agent, host: server });
        expect({ ok: claimed.ok, codes: codes(claimed) }).toEqual({ ok: true, codes: [] });
        const claims = db
            .query<{ session_id: string }, [string]>("SELECT session_id FROM claims WHERE item = ? AND active = 1")
            .all(member)
            .map((row) => row.session_id);
        expect(claims).toEqual([claimKeyOf(actorOf(agent).actor)]);

        const ticked = await callWorkHere(
            "finish",
            { ref: member, proof: "bun scripts/test.ts, on the server, abc1234" },
            { caller: agent, host: server }
        );
        expect({ ok: ticked.ok, codes: codes(ticked) }).toEqual({ ok: true, codes: [] });

        for (const ref of [member, handoff]) {
            const said = await callWorkHere("comment", { ref, text: `seen ${ref}` }, { caller: dana, host: server });
            expect({ ok: said.ok, codes: codes(said) }).toEqual({ ok: true, codes: [] });
        }

        const state = db.query<{ state: string }, [string]>("SELECT state FROM items WHERE id = ?").get(member);
        expect(state?.state).toBe("done");
        const kinds = (item: string) =>
            db
                .query<{ kind: string; actor: string }, [string]>(
                    "SELECT kind, actor FROM changes WHERE item = ? ORDER BY seq"
                )
                .all(item)
                .map(
                    (row) =>
                        `${row.kind}:${(SafeJSON.parse(row.actor) as { person?: { handle: string } }).person?.handle}`
                );
        expect(kinds(member)).toEqual(["created:dana", "claimed:dana", "moved:dana", "moved:dana", "commented:dana"]);
        expect(kinds(handoff)).toEqual(["created:dana", "linked:dana", "linked:dana", "commented:dana"]);
    });

    test("a handoff posted and filled through the store keeps its members in numbered slots", async () => {
        const dana = personCaller("dana", "owner");
        const first = await addedOnServer(dana, { title: "First", type: "task" });
        const second = await addedOnServer(dana, { title: "Second", type: "task" });
        const { actor, project } = actorOf(dana);
        const ctx: WorkContext = {
            db,
            actor,
            project,
            ports: server.ports(db, projectRuleLoader({ project: PROJECT })),
        };
        const posted = await write(ctx, { verb: "handoff", title: "Posted here", from: [first], target: "claude" });

        if (!posted.ok) {
            throw new Error(codes(posted).join(", "));
        }

        const handoff = posted.data.handoff ?? "";
        expect(handoff).toMatch(/^h_[a-z0-9]+$/);
        expect(codes(posted)).toEqual(["TARGET_UNUSED"]);
        expect(memberSlot(handoff, first)).toBe("t1");

        const filled = await write(ctx, { verb: "add-member", refs: [second], to: handoff });
        expect({ ok: filled.ok, codes: codes(filled) }).toEqual({ ok: true, codes: [] });
        expect(memberSlot(handoff, second)).toBe("t2");
        expect<string | undefined>(sqlView(db).resolve(`${handoff}:t2`)?.item.id).toBe(second);
    });
});

describe("the claimed lineage of a person's agent", () => {
    function spottedIn(item: string): string[] {
        return db
            .query<{ to_id: string }, [string]>("SELECT to_id FROM refs WHERE kind = 'spotted-in' AND from_id = ?")
            .all(item)
            .map((row) => row.to_id);
    }

    test("an agent of dana sees the claim of dana's lead session, never a claim of alice's", async () => {
        const lead = agentCaller("dana", "dana-lead");
        const leadWork = await addedOnServer(lead, { title: "Lead work", type: "task" });
        const claimed = await callWorkHere("claim", { ref: leadWork }, { caller: lead, host: server });
        expect(claimed.ok).toBe(true);

        // alice is a reader and may not claim; her lead's claim row is written as the store keys it.
        const alice = actorOf(agentCaller("alice", "alice-lead")).actor;
        const aliceWork = await addedOnServer(personCaller("dana", "owner"), { title: "Alice work", type: "task" });
        db.query("INSERT INTO claims (item, session_id, by, ts, active) VALUES (?, ?, ?, ?, 1)").run(
            aliceWork,
            claimKeyOf(alice),
            SafeJSON.stringify(alice),
            "2026-12-17T08:00:00.000Z"
        );

        const child = agentCaller("dana", "dana-child", ["dana-lead"]);
        expect(spottedIn(await spotted(child))).toEqual([leadWork]);

        const stray = agentCaller("dana", "dana-stray", ["alice-lead", claimKeyOf(alice)]);
        expect(spottedIn(await spotted(stray))).toEqual([]);
    });

    async function spotted(caller: Caller): Promise<string> {
        const reply = await callWorkHere(
            "spot",
            { title: "seen beside the lead", type: "bug" },
            { caller, host: server }
        );

        if (!reply.ok) {
            throw new Error(codes(reply).join(", "));
        }

        return (reply.data as { items: { id: string }[] }).items[0].id;
    }
});

describe("the Mac host", () => {
    test("a person caller is refused, and the caller here has no access level", async () => {
        const mac = macHost();
        expect(codes(await callWorkHere("list", {}, { caller: personCaller("dana", "owner"), host: mac }))).toEqual([
            "NO_CAPABILITY",
        ]);
        const slot = {
            kind: "connector-api-token",
            connector: "tracker",
            project: PROJECT,
            baseUrl: "https://t.example.com",
        } as const;
        expect(codes(await depositWorkHere(slot, "s", { caller: personCaller("dana", "owner"), host: mac }))).toEqual([
            "NO_CAPABILITY",
        ]);
        expect(actorOf({ kind: "surface", project: PROJECT, surface: "hub" })).toMatchObject({
            access: null,
            project: PROJECT,
        });
    });
});

describe("the table of hosts", () => {
    test("each port is there exactly when its host has the capability", () => {
        for (const kind of Object.keys(HOSTS) as (keyof typeof HOSTS)[]) {
            const host = kind === "server" ? server : HOSTS[kind]();
            const ports = host.ports(db, projectRuleLoader({ project: PROJECT }));

            for (const key of Object.keys(PORT_NEEDS) as (keyof WorkPorts)[]) {
                const need = PORT_NEEDS[key];
                expect({ kind, key, present: portPresent(ports[key]) }).toEqual({
                    kind,
                    key,
                    present: need === null || host.facts.has.has(need),
                });
            }

            for (const capability of host.facts.has) {
                expect(CAPABILITIES).toContain(capability);
            }

            // Reminders are a connector, not a port: the host's connector table holds them exactly when it has them.
            expect("reminders" in connectorsFor(host.facts.has)).toBe(host.facts.has.has("reminders"));
        }
    });

    test("a server host has the vault only with a key, as its HTTP server says; an explicit answer wins", async () => {
        const url = "https://work.example.com";
        const vaultOf = (vault?: boolean) =>
            serverHost({ devices, url, ...(vault !== undefined ? { vault } : {}) }).facts.has.has("vault");

        await env.testing.withOverrides({ GENESIS_TOOLS_MASTER_KEY: undefined }, () => {
            expect(vaultOf()).toBe(false);
            expect(vaultOf(true)).toBe(true);
        });
        await env.testing.withOverrides({ GENESIS_TOOLS_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") }, () => {
            expect(vaultOf()).toBe(true);
            expect(vaultOf(false)).toBe(false);
        });
    });

    test("a home with the server config is a server host", () => {
        expect(hostHere().facts.kind).toBe("mac");
        const path = workServerConfigPath();
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, SafeJSON.stringify({ version: 1, publicUrl: "https://work.example.com" }));

        try {
            const host = hostHere();
            expect(host.facts.kind).toBe("server");
            expect(host.facts.url).toBe("https://work.example.com");
        } finally {
            unlinkSync(path);
        }
    });
});
