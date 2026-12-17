import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { claimedHandoffTree, handoffClaimantIds } from "@genesiscz/utils/work/claimed-handoffs";
import { gatherContext } from "@genesiscz/utils/work/context";
import type { Caller } from "@genesiscz/utils/work/door";
import { CAPABILITIES } from "@genesiscz/utils/work/hosting/needs";
import { addPerson, admittedOf, listPeople } from "@genesiscz/utils/work/people/store";
import type { Access, PersonId } from "@genesiscz/utils/work/people/types";
import { projectRuleLoader } from "@genesiscz/utils/work/rules/load";
import type { WorkPorts } from "@genesiscz/utils/work/service";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
import { claimKeyOf } from "@genesiscz/utils/work/store/view";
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
const server = serverHost({ devices, url: "https://work.example.com" });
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
