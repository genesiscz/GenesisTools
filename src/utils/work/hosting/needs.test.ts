import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { Reply } from "@genesiscz/utils/output/reply";
import { type WorkMethodName, workMethods } from "../api";
import { callWork, type WorkSession } from "../handlers";
import type { Actor, PersonStamp } from "../model/item";
import { addPerson, listPeople, setPerson } from "../people/store";
import type { Access, PersonId } from "../people/types";
import type { PeoplePort } from "../ports";
import { openWorkDb } from "../store/db";
import { type HostFacts, MAC_HOST_FACTS, METHOD_NEEDS, refusalOf, SLOT_NEEDS } from "./needs";

const NOW = "2026-12-17T10:00:00.000Z";
const PEOPLE_METHODS = new Set<WorkMethodName>(["people", "peopleAdd", "peopleSet", "myGet", "mySet"]);
const SERVER: HostFacts = { kind: "server", has: new Set(["people", "vault"]), url: "https://work.example.com" };

let n = 0;

function actorOf(input: { kind: "owner" | "agent"; sessionId: string | null; person?: PersonStamp }): Actor {
    return {
        kind: input.kind,
        harness: input.kind === "owner" ? "web" : "claude",
        sessionId: input.sessionId,
        sessionTitle: null,
        model: null,
        host: null,
        subagentId: null,
        project: "App",
        repoRoot: null,
        branch: null,
        commitSha: null,
        ...(input.person !== undefined ? { person: input.person } : {}),
    };
}

function sessionOf(input: {
    db: Database;
    actor: Actor;
    host?: HostFacts;
    access?: Access;
    people?: PeoplePort;
}): WorkSession {
    return {
        ctx: {
            db: input.db,
            actor: input.actor,
            project: "App",
            now: () => NOW,
            random: () => `x${String(n++).padStart(7, "0")}`,
            ports: {
                legacy: {
                    write: async () => ({ ok: false }),
                    check: async (actions) => actions.map(() => ({ ok: true })),
                },
                delivery: { place: async () => null, deliver: async () => ({ outcome: "unknown", to: null, at: "" }) },
                ...(input.people !== undefined ? { people: input.people } : {}),
            },
        },
        call: {},
        alive: async () => null,
        context: async () => {
            throw new Error("these calls need no session context");
        },
        ...(input.host !== undefined ? { host: input.host } : {}),
        ...(input.access !== undefined ? { access: input.access } : {}),
    };
}

function codes(reply: Reply<unknown>): string[] {
    return reply.diagnostics.filter((d) => d.severity === "error").map((d) => d.code);
}

function fakePeople(db: Database): PeoplePort {
    return {
        list: () => listPeople(db),
        add: (input) => addPerson(db, { ...input, now: NOW }),
        set: async (id, patch) => setPerson(db, id, { ...patch, now: NOW }),
    };
}

describe("the needs table", () => {
    test("has a row for each method name and each slot kind", () => {
        expect(Object.keys(METHOD_NEEDS).sort()).toEqual(Object.keys(workMethods).sort());
        expect(Object.keys(SLOT_NEEDS)).toEqual(["connector-api-token"]);
    });

    test("a Mac host with no person refuses no method of today, and only the people methods", () => {
        const refused = (Object.keys(METHOD_NEEDS) as WorkMethodName[]).filter(
            (method) => refusalOf(method, MAC_HOST_FACTS, null) !== null
        );
        expect(new Set(refused)).toEqual(PEOPLE_METHODS);
    });

    test("a reader is refused add, a member is not; an agent is refused a human method", () => {
        expect(refusalOf("add", SERVER, { access: "reader", human: true })?.code).toBe("NO_ACCESS");
        expect(refusalOf("add", SERVER, { access: "member", human: false })).toBeNull();
        expect(refusalOf("list", SERVER, { access: "reader", human: false })).toBeNull();
        expect(refusalOf("peopleAdd", SERVER, { access: "admin", human: false })?.code).toBe("HUMAN_ONLY");
        expect(refusalOf("peopleAdd", SERVER, { access: "admin", human: true })).toBeNull();
    });

    test("a host without a capability refuses its methods for every caller", () => {
        expect(refusalOf("machineSet", SERVER, { access: "admin", human: true })?.code).toBe("NO_CAPABILITY");
        expect(refusalOf("sessions", SERVER, null)?.code).toBe("NO_CAPABILITY");
    });

    test("snooze needs the triggers its handler reads, so a host without them refuses it at the gate", () => {
        expect(refusalOf("snooze", SERVER, { access: "member", human: true })?.code).toBe("NO_CAPABILITY");
        expect(refusalOf("snooze", MAC_HOST_FACTS, null)).toBeNull();
    });
});

describe("the contract in a store without people", () => {
    test("about answers local, no person, and the people methods refused; the people methods answer PEOPLE_MISSING", async () => {
        const db = openWorkDb(":memory:");
        const session = sessionOf({ db, actor: actorOf({ kind: "owner", sessionId: null }) });
        const about = await callWork("about", {}, session);
        expect(about.ok).toBe(true);
        expect(about.ok && workMethods.about.result.parse(about.data)).toMatchObject({
            api: 1,
            store: { kind: "local" },
            person: null,
            refused: { people: "NO_CAPABILITY", myGet: "NO_CAPABILITY" },
        });
        expect(about.ok && Object.keys(workMethods.about.result.parse(about.data).cannot)).toEqual(["people"]);

        for (const method of ["people", "myGet"] as const) {
            const params = method === "myGet" ? { keys: ["web.settings"] } : {};
            expect(codes(await callWork(method, params, session))).toEqual(["PEOPLE_MISSING"]);
        }
    });

    test("a claim keys by the raw session id, and the owner's release frees it, as before people", async () => {
        const db = openWorkDb(":memory:");
        const agent = sessionOf({ db, actor: actorOf({ kind: "agent", sessionId: "s1" }) });
        const added = await callWork("add", { title: "A thing", type: "task" }, agent);
        const id = added.ok ? (added.data as { items: { id: string }[] }).items[0].id : "";
        expect((await callWork("claim", { ref: id }, agent)).ok).toBe(true);
        expect(db.query("SELECT session_id FROM claims").all()).toEqual([{ session_id: "s1" }]);

        const owner = sessionOf({ db, actor: actorOf({ kind: "owner", sessionId: null }) });
        expect((await callWork("release", { ref: id }, owner)).ok).toBe(true);
        expect(db.query("SELECT session_id, active FROM claims").all()).toEqual([{ session_id: "s1", active: 0 }]);
    });
});

describe("the contract with people", () => {
    const dana: PersonStamp = { id: "p_dana0001", handle: "dana", name: "Dana" };
    const alice: PersonStamp = { id: "p_alice001", handle: "alice", name: "Alice" };

    test("the gate refuses a reader's add before the handler runs, and about lists it", async () => {
        const db = openWorkDb(":memory:");
        const session = sessionOf({
            db,
            actor: actorOf({ kind: "owner", sessionId: null, person: dana }),
            host: SERVER,
            access: "reader",
        });
        expect(codes(await callWork("add", { title: "x" }, session))).toEqual(["NO_ACCESS"]);
        expect(db.query("SELECT count(*) AS n FROM items").get()).toEqual({ n: 0 });

        const about = await callWork("about", {}, session);
        expect(about.ok && workMethods.about.result.parse(about.data)).toMatchObject({
            store: { kind: "server", url: "https://work.example.com" },
            person: { handle: "dana", access: "reader" },
            refused: { add: "NO_ACCESS", peopleAdd: "NO_ACCESS", machineSet: "NO_CAPABILITY" },
        });
    });

    test("myGet and mySet use the person's own rows; uiGet stays the store's", async () => {
        const db = openWorkDb(":memory:");
        const danaSession = sessionOf({ db, actor: actorOf({ kind: "owner", sessionId: null, person: dana }) });
        const aliceSession = sessionOf({ db, actor: actorOf({ kind: "owner", sessionId: null, person: alice }) });
        const value = { v: 1, global: { density: "tight" }, projects: {} };
        expect(await callWork("mySet", { key: "web.settings", value }, danaSession)).toMatchObject({
            ok: true,
            data: { rev: 1 },
        });
        expect(codes(await callWork("mySet", { key: "web.settings", value, ifRev: 0 }, danaSession))).toEqual([
            "REV_CONFLICT",
        ]);
        expect(await callWork("myGet", { keys: ["web.settings"] }, danaSession)).toMatchObject({
            data: { values: { "web.settings": { value, rev: 1 } } },
        });
        expect(await callWork("myGet", { keys: ["web.settings"] }, aliceSession)).toMatchObject({
            data: { values: { "web.settings": null } },
        });
        expect(await callWork("uiGet", { keys: ["web.settings"] }, danaSession)).toMatchObject({
            data: { values: { "web.settings": null } },
        });
    });

    test("people writes go through the port and its refusals become codes", async () => {
        const db = openWorkDb(":memory:");
        const session = sessionOf({
            db,
            actor: actorOf({ kind: "owner", sessionId: null, person: dana }),
            people: fakePeople(db),
        });
        const added = await callWork("peopleAdd", { handle: "dana", access: "admin" }, session);
        expect(added).toMatchObject({ ok: true, data: { person: { handle: "dana", name: "dana", access: "admin" } } });
        expect(codes(await callWork("peopleAdd", { handle: "DANA" }, session))).toEqual(["HANDLE_TAKEN"]);
        expect(codes(await callWork("peopleSet", { person: "dana", access: "member" }, session))).toEqual([
            "LAST_ADMIN",
        ]);
        expect(codes(await callWork("peopleSet", { person: "nobody" }, session))).toEqual(["NOT_FOUND"]);
        expect(codes(await callWork("peopleAdd", { handle: "alice" }, { ...session, call: { dryRun: true } }))).toEqual(
            ["NO_DRY_RUN"]
        );
        const listed = await callWork("people", {}, session);
        expect(listed.ok && (listed.data as { people: { id: PersonId }[] }).people).toHaveLength(1);
    });

    test("a repeat of the request id of peopleAdd and mySet answers the stored reply and writes nothing", async () => {
        const db = openWorkDb(":memory:");
        const base = sessionOf({
            db,
            actor: actorOf({ kind: "owner", sessionId: null, person: dana }),
            people: fakePeople(db),
        });
        const session = { ...base, call: { request: "req-1" } };
        const added = await callWork("peopleAdd", { handle: "carol" }, session);
        expect(added.ok).toBe(true);
        const again = await callWork("peopleAdd", { handle: "carol" }, session);
        expect(again).toMatchObject({ ok: true, receipt: { replayed: true } });
        expect(again.ok && again.data).toEqual(added.ok && added.data);
        expect(listPeople(db)).toHaveLength(1);
        expect(
            codes(await callWork("peopleAdd", { handle: "carol" }, { ...base, call: { request: "req-2" } }))
        ).toEqual(["HANDLE_TAKEN"]);

        const value = { v: 1, global: {}, projects: {} };
        const mine = { ...base, call: { request: "req-3" } };
        expect(await callWork("mySet", { key: "web.settings", value, ifRev: 0 }, mine)).toMatchObject({
            ok: true,
            data: { rev: 1 },
        });
        expect(await callWork("mySet", { key: "web.settings", value, ifRev: 0 }, mine)).toMatchObject({
            ok: true,
            data: { rev: 1 },
            receipt: { replayed: true },
        });

        const shared = { ...base, call: { request: "req-4" } };
        expect(await callWork("uiSet", { key: "web.settings", value, ifRev: 0 }, shared)).toMatchObject({
            ok: true,
            data: { rev: 1 },
        });
        expect(await callWork("uiSet", { key: "web.settings", value, ifRev: 0 }, shared)).toMatchObject({
            ok: true,
            data: { rev: 1 },
            receipt: { replayed: true },
        });

        const renamed = { ...base, call: { request: "req-5" } };
        expect(await callWork("peopleSet", { person: "carol", name: "Carol A" }, renamed)).toMatchObject({ ok: true });
        await setPerson(db, listPeople(db)[0].id, { name: "Carol B", now: NOW });
        expect(await callWork("peopleSet", { person: "carol", name: "Carol A" }, renamed)).toMatchObject({
            ok: true,
            receipt: { replayed: true },
        });
        expect(listPeople(db)[0].name).toBe("Carol B");
    });

    test("a batch reads the caller's access again before each call, so a lowered or revoked caller stops", async () => {
        const db = openWorkDb(":memory:");
        const people = fakePeople(db);
        const erin = people.add({ handle: "erin", name: "Erin", access: "admin" });
        people.add({ handle: "frank", name: "Frank", access: "admin" });
        const session = sessionOf({
            db,
            actor: actorOf({ kind: "owner", sessionId: null, person: { id: erin.id, handle: "erin", name: "Erin" } }),
            host: SERVER,
            access: "admin",
            people,
        });

        const lowered = await callWork(
            "batch",
            {
                calls: [
                    { method: "peopleSet", params: { person: "erin", access: "reader" } },
                    { method: "peopleAdd", params: { handle: "gina" } },
                ],
            },
            session
        );
        expect(codes(lowered)).toEqual(["BATCH_STOPPED", "NO_ACCESS"]);
        expect(listPeople(db).map((p) => p.handle)).toEqual(["erin", "frank"]);

        await setPerson(db, erin.id, { access: "admin", now: NOW });
        const revoked = await callWork(
            "batch",
            {
                calls: [
                    { method: "peopleSet", params: { person: "erin", revoked: true } },
                    { method: "peopleAdd", params: { handle: "gina" } },
                ],
            },
            session
        );
        expect(codes(revoked)).toEqual(["BATCH_STOPPED"]);
        expect(listPeople(db).map((p) => p.handle)).toEqual(["erin", "frank"]);
    });

    test("two people's agents with one session id keep two claims, and each releases its own", async () => {
        const db = openWorkDb(":memory:");
        const danaAgent = sessionOf({ db, actor: actorOf({ kind: "agent", sessionId: "s1", person: dana }) });
        const aliceAgent = sessionOf({ db, actor: actorOf({ kind: "agent", sessionId: "s1", person: alice }) });
        const added = await callWork("add", { title: "Shared", type: "task" }, danaAgent);
        const id = added.ok ? (added.data as { items: { id: string }[] }).items[0].id : "";
        expect((await callWork("claim", { ref: id }, danaAgent)).ok).toBe(true);
        expect((await callWork("claim", { ref: id }, aliceAgent)).ok).toBe(true);
        expect(db.query("SELECT session_id FROM claims ORDER BY session_id").all()).toEqual([
            { session_id: "p_alice001/s1" },
            { session_id: "p_dana0001/s1" },
        ]);

        expect((await callWork("release", { ref: id }, aliceAgent)).ok).toBe(true);
        expect(db.query("SELECT session_id, active FROM claims ORDER BY session_id").all()).toEqual([
            { session_id: "p_alice001/s1", active: 0 },
            { session_id: "p_dana0001/s1", active: 1 },
        ]);
    });
});
