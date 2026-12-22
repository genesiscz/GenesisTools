import type { PersonStamp } from "../model/item";

export type PersonId = string & { readonly __brand: "PersonId" }; // "p_" and 8 of [a-z0-9]

/** Ordered: each level includes the ones before it. A standing in the STORE. It is not an item role (ROLES stay). */
export const ACCESS_LEVELS = ["reader", "member", "admin"] as const;
export type Access = (typeof ACCESS_LEVELS)[number];

/**
 * The key a handle is unique by: the handle folded to lower case for any letter, in one Unicode form. SQLite's NOCASE
 * folds only ASCII, so "Écho" and "écho" would both be stored under it.
 */
export function handleKeyOf(handle: string): string {
    return handle.normalize("NFC").toLowerCase();
}

export function accessAtLeast(have: Access, need: Access): boolean {
    return ACCESS_LEVELS.indexOf(have) >= ACCESS_LEVELS.indexOf(need);
}

export interface Person {
    id: PersonId;
    handle: string;
    name: string;
    access: Access;
    createdTs: string;
    revokedTs: string | null;
}

declare const admitted: unique symbol;

/** Proof that a device token was checked against a live row of people. Only admittedOf makes one. */
export interface AdmittedPerson {
    readonly [admitted]: true;
    person: PersonStamp;
    access: Access;
    device: string;
}

export interface IdentityLink {
    provider: string;
    subject: string;
    person: PersonId;
    label: string;
    data: unknown;
    createdTs: string;
    lastUsedTs: string | null;
}
