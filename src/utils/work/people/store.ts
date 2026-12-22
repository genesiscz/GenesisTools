/**
 * The people of a store and the identities that sign them in: pure reads and writes on a work database handle. No
 * HTTP and no pairing here. The people row is the authority: a revoked person is refused even while a device of theirs
 * is still live.
 */
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { SafeJSON } from "@genesiscz/utils/json";
import { OWNER_NAMES, WORKER_NAME } from "../mentions";
import type { PersonStamp } from "../model/item";
import {
    ACCESS_LEVELS,
    type Access,
    type AdmittedPerson,
    handleKeyOf,
    type IdentityLink,
    type Person,
    type PersonId,
} from "./types";

export type PeopleErrorCode = "BAD_HANDLE" | "HANDLE_TAKEN" | "BAD_ACCESS";

/** A refused write of a person whose input a caller can fix: a handle that is malformed or already taken. */
export class PeopleError extends Error {
    readonly code: PeopleErrorCode;

    constructor(code: PeopleErrorCode, message: string) {
        super(message);
        this.name = "PeopleError";
        this.code = code;
    }
}

/** A handle is one mention word, so `@handle` names the person in a comment. */
const HANDLE = /^(?:[\p{L}\p{N}_][\p{L}\p{N}_.-]*[\p{L}\p{N}_]|[\p{L}\p{N}_])$/u;
const HANDLE_MAX = 40;
const RESERVED_HANDLES = new Set([...OWNER_NAMES, WORKER_NAME]);
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

interface PersonRow {
    id: string;
    handle: string;
    name: string;
    access: string;
    created_ts: string;
    revoked_ts: string | null;
}

interface LinkRow {
    provider: string;
    subject: string;
    person: string;
    label: string;
    data: string | null;
    created_ts: string;
    last_used_ts: string | null;
}

const PERSON_COLUMNS = "id, handle, name, access, created_ts, revoked_ts";
const LINK_COLUMNS = "provider, subject, person, label, data, created_ts, last_used_ts";

function isAccess(value: string): value is Access {
    return (ACCESS_LEVELS as readonly string[]).includes(value);
}

function newPersonId(): PersonId {
    let out = "p_";

    for (const byte of randomBytes(8)) {
        out += ID_ALPHABET[byte % ID_ALPHABET.length];
    }

    return out as PersonId;
}

function personOf(row: PersonRow): Person {
    return {
        id: row.id as PersonId,
        handle: row.handle,
        name: row.name,
        // A row only gets an access through addPerson and setPerson, which check it; an unknown one reads as the least.
        access: isAccess(row.access) ? row.access : "reader",
        createdTs: row.created_ts,
        revokedTs: row.revoked_ts,
    };
}

function linkOf(row: LinkRow): IdentityLink {
    return {
        provider: row.provider,
        subject: row.subject,
        person: row.person as PersonId,
        label: row.label,
        data: row.data === null ? null : SafeJSON.parse(row.data, { strict: true }),
        createdTs: row.created_ts,
        lastUsedTs: row.last_used_ts,
    };
}

function personRow(db: Database, id: string): PersonRow | null {
    return db.query<PersonRow, [string]>(`SELECT ${PERSON_COLUMNS} FROM people WHERE id = ?`).get(id);
}

function checkAccess(access: string): Access {
    if (!isAccess(access)) {
        throw new PeopleError("BAD_ACCESS", `access must be one of ${ACCESS_LEVELS.join(", ")}, not "${access}"`);
    }

    return access;
}

/** Every person of the store, revoked ones included, oldest first. */
export function listPeople(db: Database): Person[] {
    return db
        .query<PersonRow, []>(`SELECT ${PERSON_COLUMNS} FROM people ORDER BY created_ts, rowid`)
        .all()
        .map(personOf);
}

/** Adds a person. A handle is unique without case, also against a revoked person. */
export function addPerson(db: Database, input: { handle: string; name: string; access: Access; now: string }): Person {
    const handle = input.handle.trim();

    if (handle.length > HANDLE_MAX || !HANDLE.test(handle) || RESERVED_HANDLES.has(handle.toLowerCase())) {
        throw new PeopleError(
            "BAD_HANDLE",
            `"${input.handle}" is not a handle: one word of letters, digits, "_", "." or "-", at most ${HANDLE_MAX} characters, not ${[...RESERVED_HANDLES].join(", ")}`
        );
    }

    const access = checkAccess(input.access);
    const name = input.name.trim() || handle;

    return db
        .transaction(() => {
            const key = handleKeyOf(handle);
            const taken = db
                .query<{ id: string }, [string, string]>("SELECT id FROM people WHERE handle_key = ? OR handle = ?")
                .get(key, handle);

            if (taken !== null) {
                throw new PeopleError("HANDLE_TAKEN", `the handle "${handle}" is taken`);
            }

            const id = newPersonId();
            db.query(
                "INSERT INTO people (id, handle, handle_key, name, access, created_ts, revoked_ts) VALUES (?, ?, ?, ?, ?, ?, NULL)"
            ).run(id, handle, key, name, access, input.now);
            const row = personRow(db, id);

            if (row === null) {
                throw new Error(`the person ${id} was not written`);
            }

            return personOf(row);
        })
        .immediate();
}

/**
 * Changes a person's name, access or revoked state. Null for an unknown id. The store keeps at least one live admin:
 * a patch that would revoke or lower the last one is refused with LAST_ADMIN and writes nothing.
 */
export function setPerson(
    db: Database,
    id: PersonId,
    patch: { name?: string; access?: Access; revoked?: boolean; now: string }
): Person | { refused: "LAST_ADMIN" } | null {
    const access = patch.access === undefined ? undefined : checkAccess(patch.access);

    return db
        .transaction((): Person | { refused: "LAST_ADMIN" } | null => {
            const row = personRow(db, id);

            if (row === null) {
                return null;
            }

            const wasLiveAdmin = row.access === "admin" && row.revoked_ts === null;
            const revokedAfter = patch.revoked ?? row.revoked_ts !== null;
            const staysLiveAdmin = (access ?? row.access) === "admin" && !revokedAfter;

            if (wasLiveAdmin && !staysLiveAdmin) {
                const others = db
                    .query<{ n: number }, [string]>(
                        "SELECT COUNT(*) AS n FROM people WHERE access = 'admin' AND revoked_ts IS NULL AND id != ?"
                    )
                    .get(id);

                if ((others?.n ?? 0) === 0) {
                    return { refused: "LAST_ADMIN" };
                }
            }

            const name = patch.name === undefined ? row.name : patch.name.trim() || row.handle;
            let revokedTs = row.revoked_ts;

            if (patch.revoked === true && revokedTs === null) {
                revokedTs = patch.now;
            } else if (patch.revoked === false) {
                revokedTs = null;
            }

            db.query("UPDATE people SET name = ?, access = ?, revoked_ts = ? WHERE id = ?").run(
                name,
                access ?? row.access,
                revokedTs,
                id
            );

            return personOf({ ...row, name, access: access ?? row.access, revoked_ts: revokedTs });
        })
        .immediate();
}

/**
 * Admits a paired device: its subject must name a live person of this store. Null for a device with no subject, an
 * unknown person or a revoked one, also when the device itself is still live.
 */
export function admittedOf(db: Database, device: { id: string; subject?: string }): AdmittedPerson | null {
    if (device.subject === undefined || device.subject === "") {
        return null;
    }

    const row = personRow(db, device.subject);

    if (row === null || row.revoked_ts !== null) {
        return null;
    }

    const person = personOf(row);
    const stamp: PersonStamp = { id: person.id, handle: person.handle, name: person.name };
    // The brand is type-only: this function is the one place that may claim the check was made.
    return { person: stamp, access: person.access, device: device.id } as AdmittedPerson;
}

/** The link of one identity of a provider (a passkey's credential id, a future WorkOS user id). */
export function findLink(db: Database, key: { provider: string; subject: string }): IdentityLink | null {
    const row = db
        .query<LinkRow, [string, string]>(
            `SELECT ${LINK_COLUMNS} FROM person_identities WHERE provider = ? AND subject = ?`
        )
        .get(key.provider, key.subject);

    return row === null ? null : linkOf(row);
}

/** Links an identity to a person. A provider and subject that are already linked, to anybody, are refused. */
export function saveLink(
    db: Database,
    link: Omit<IdentityLink, "createdTs" | "lastUsedTs"> & { now: string }
): IdentityLink | { refused: "LINK_TAKEN" } {
    return db
        .transaction((): IdentityLink | { refused: "LINK_TAKEN" } => {
            if (findLink(db, link) !== null) {
                return { refused: "LINK_TAKEN" };
            }

            db.query(
                "INSERT INTO person_identities (provider, subject, person, label, data, created_ts, last_used_ts) VALUES (?, ?, ?, ?, ?, ?, NULL)"
            ).run(
                link.provider,
                link.subject,
                link.person,
                link.label,
                link.data === undefined ? null : SafeJSON.stringify(link.data, { strict: true }),
                link.now
            );

            return {
                provider: link.provider,
                subject: link.subject,
                person: link.person,
                label: link.label,
                data: link.data ?? null,
                createdTs: link.now,
                lastUsedTs: null,
            };
        })
        .immediate();
}

/**
 * Marks a link as used now, and replaces its data when a proof brings new data (a passkey's new counter). A sign-in
 * that does not save the counter would accept a replayed assertion. null: no such link.
 */
export function touchLink(
    db: Database,
    key: { provider: string; subject: string },
    update: { data?: unknown; now: string }
): IdentityLink | null {
    const changed =
        update.data === undefined
            ? db
                  .query("UPDATE person_identities SET last_used_ts = ? WHERE provider = ? AND subject = ?")
                  .run(update.now, key.provider, key.subject)
            : db
                  .query("UPDATE person_identities SET last_used_ts = ?, data = ? WHERE provider = ? AND subject = ?")
                  .run(update.now, SafeJSON.stringify(update.data, { strict: true }), key.provider, key.subject);

    return changed.changes === 0 ? null : findLink(db, key);
}

/** Every identity of a person, oldest first. */
export function linksOf(db: Database, person: PersonId): IdentityLink[] {
    return db
        .query<LinkRow, [string]>(
            `SELECT ${LINK_COLUMNS} FROM person_identities WHERE person = ? ORDER BY created_ts, rowid`
        )
        .all(person)
        .map(linkOf);
}

/** Removes one identity of a person. False when the person holds no such link. */
export function dropLink(db: Database, key: { provider: string; subject: string; person: PersonId }): boolean {
    return (
        db
            .query("DELETE FROM person_identities WHERE provider = ? AND subject = ? AND person = ?")
            .run(key.provider, key.subject, key.person).changes > 0
    );
}
