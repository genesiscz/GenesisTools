import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openWorkDb } from "../store/db";
import { WORK_MIGRATIONS } from "../store/schema";
import {
    addPerson,
    admittedOf,
    dropLink,
    findLink,
    linksOf,
    listPeople,
    PeopleError,
    saveLink,
    setPerson,
    touchLink,
} from "./store";
import type { Person } from "./types";

const NOW = "2026-12-17T10:00:00.000Z";
const LATER = "2026-12-17T11:00:00.000Z";

let db: Database;

beforeEach(() => {
    db = openWorkDb(":memory:");
});

afterEach(() => {
    db.close();
});

function person(handle: string, access: Person["access"] = "member"): Person {
    return addPerson(db, { handle, name: "", access, now: NOW });
}

describe("people", () => {
    test("a handle is unique without case, also against a revoked person", () => {
        const dana = person("dana", "admin");
        expect(dana.id).toMatch(/^p_[a-z0-9]{8}$/);
        expect(dana.name).toBe("dana");
        expect(() => person("DANA")).toThrow(PeopleError);

        const alice = person("alice");
        expect(setPerson(db, alice.id, { revoked: true, now: LATER })).toMatchObject({ revokedTs: LATER });
        expect(() => person("Alice")).toThrow(/taken/);
        expect(listPeople(db).map((p) => p.handle)).toEqual(["dana", "alice"]);
    });

    test("a handle is unique without case for any letter, not only ASCII", () => {
        person("Écho");
        expect(() => person("écho")).toThrow(/taken/);
        expect(() =>
            db.run(
                "INSERT INTO people (id, handle, handle_key, name, access, created_ts) VALUES ('p_x', 'ÉCHO', 'écho', 'x', 'member', ?)",
                [NOW]
            )
        ).toThrow();
        expect(listPeople(db).map((p) => p.handle)).toEqual(["Écho"]);
    });

    test("the handle key migration keys the oldest of two handles that differ only in non-ASCII case", () => {
        const old = new Database(":memory:");
        const at = WORK_MIGRATIONS.findIndex((migration) => migration.id === "2026-12-work-people-handle-key");

        for (const migration of WORK_MIGRATIONS.slice(0, at)) {
            migration.apply(old, { tableName: "work" });
        }

        old.run("INSERT INTO people (id, handle, name, access, created_ts) VALUES ('p_a', 'Écho', 'a', 'admin', ?)", [
            NOW,
        ]);
        old.run("INSERT INTO people (id, handle, name, access, created_ts) VALUES ('p_b', 'écho', 'b', 'member', ?)", [
            LATER,
        ]);
        WORK_MIGRATIONS[at].apply(old, { tableName: "work" });
        expect(old.query("SELECT id, handle_key FROM people ORDER BY id").all()).toEqual([
            { id: "p_a", handle_key: "écho" },
            { id: "p_b", handle_key: null },
        ]);
        expect(() => addPerson(old, { handle: "ÉCHO", name: "", access: "member", now: LATER })).toThrow(/taken/);
        old.close();
    });

    test("a handle that is not one mention word, or a reserved name, is refused", () => {
        for (const handle of ["two words", "me", "Owner", "worker", "-dash", ""]) {
            expect(() => person(handle)).toThrow(PeopleError);
        }
    });

    test("the last admin cannot be revoked or lowered", () => {
        const dana = person("dana", "admin");
        expect(setPerson(db, dana.id, { revoked: true, now: LATER })).toEqual({ refused: "LAST_ADMIN" });
        expect(setPerson(db, dana.id, { access: "member", now: LATER })).toEqual({ refused: "LAST_ADMIN" });
        expect(listPeople(db)[0]).toMatchObject({ access: "admin", revokedTs: null });

        const alice = person("alice", "admin");
        expect(setPerson(db, dana.id, { access: "member", now: LATER })).toMatchObject({ access: "member" });
        expect(setPerson(db, alice.id, { revoked: true, now: LATER })).toEqual({ refused: "LAST_ADMIN" });
        expect(setPerson(db, alice.id, { name: "Alice A.", now: LATER })).toMatchObject({ name: "Alice A." });
        expect(setPerson(db, "p_missing0" as Person["id"], { name: "x", now: LATER })).toBeNull();
    });

    test("admittedOf refuses a revoked person and a device with no subject", () => {
        person("dana", "admin");
        const alice = person("alice");
        const admitted = admittedOf(db, { id: "d1", subject: alice.id });
        expect(admitted).toMatchObject({
            person: { id: alice.id, handle: "alice", name: "alice" },
            access: "member",
            device: "d1",
        });

        expect(admittedOf(db, { id: "d2" })).toBeNull();
        expect(admittedOf(db, { id: "d3", subject: "p_unknown0" })).toBeNull();

        setPerson(db, alice.id, { revoked: true, now: LATER });
        expect(admittedOf(db, { id: "d1", subject: alice.id })).toBeNull();

        setPerson(db, alice.id, { revoked: false, now: LATER });
        expect(admittedOf(db, { id: "d1", subject: alice.id })).not.toBeNull();
    });
});

describe("identity links", () => {
    test("a link is found by provider and subject, and a second link of the same pair is refused", () => {
        const dana = person("dana", "admin");
        const alice = person("alice");
        const saved = saveLink(db, {
            provider: "passkey",
            subject: "cred-1",
            person: dana.id,
            label: "laptop",
            data: { counter: 0 },
            now: NOW,
        });
        expect(saved).toMatchObject({ person: dana.id, lastUsedTs: null, createdTs: NOW });

        expect(findLink(db, { provider: "passkey", subject: "cred-1" })).toEqual({
            provider: "passkey",
            subject: "cred-1",
            person: dana.id,
            label: "laptop",
            data: { counter: 0 },
            createdTs: NOW,
            lastUsedTs: null,
        });
        expect(findLink(db, { provider: "workos", subject: "cred-1" })).toBeNull();

        const again = { provider: "passkey", subject: "cred-1", label: "phone", data: null, now: LATER };
        expect(saveLink(db, { ...again, person: alice.id })).toEqual({ refused: "LINK_TAKEN" });
        expect(saveLink(db, { ...again, person: dana.id })).toEqual({ refused: "LINK_TAKEN" });

        expect(linksOf(db, dana.id)).toHaveLength(1);
        expect(linksOf(db, alice.id)).toEqual([]);

        // A sign-in saves the passkey's new counter and the time of use; an unknown link changes nothing.
        expect(
            touchLink(db, { provider: "passkey", subject: "cred-1" }, { data: { counter: 7 }, now: LATER })
        ).toMatchObject({
            data: { counter: 7 },
            lastUsedTs: LATER,
        });
        expect(touchLink(db, { provider: "passkey", subject: "nope" }, { now: LATER })).toBeNull();
        expect(dropLink(db, { provider: "passkey", subject: "cred-1", person: alice.id })).toBe(false);
        expect(dropLink(db, { provider: "passkey", subject: "cred-1", person: dana.id })).toBe(true);
        expect(findLink(db, { provider: "passkey", subject: "cred-1" })).toBeNull();
    });
});
