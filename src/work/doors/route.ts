/** Which store a call goes to. Pure: the file and the ask decide, and `callWorkDoor` is the only reader. */
import type { SecureRef } from "@genesiscz/utils/security/SecureRef";
import { LOCAL_STORE, type StoresFile } from "../lib/stores";

export type StoreRoute =
    | { kind: "local" }
    | { kind: "server"; name: string; url: string; token: SecureRef }
    | { kind: "broken"; name: string; reason: string };

/** True when both routes end in the same store at the same address. A broken route is never the same. */
export function sameStore(a: StoreRoute, b: StoreRoute): boolean {
    if (a.kind === "server") {
        return b.kind === "server" && a.name === b.name && a.url === b.url;
    }

    return a.kind === "local" && b.kind === "local";
}

/** `store` (the flag) wins over the project's binding. A name that the file does not hold is never a local write. */
export function routeOf(ask: { store?: string; project: string }, file: StoresFile): StoreRoute {
    const bound = Object.hasOwn(file.projects, ask.project) ? file.projects[ask.project]?.store : undefined;
    const name = ask.store ?? bound;

    if (name === undefined || name === LOCAL_STORE) {
        return { kind: "local" };
    }

    const entry = Object.hasOwn(file.stores, name) ? file.stores[name] : undefined;

    if (entry === undefined) {
        const reason =
            ask.store !== undefined
                ? `No joined store is named ${name}.`
                : `The project ${ask.project} is bound to the store ${name}, which this machine has not joined.`;
        return { kind: "broken", name, reason };
    }

    return { kind: "server", name, url: entry.url, token: entry.token };
}
