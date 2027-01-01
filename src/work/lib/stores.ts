/**
 * `stores.json` of a client machine: the work servers it joined, and which project's store is which. It is a file of
 * its own, so an older build never drops it. No file: every project is local. A token is only a pointer into the vault.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import type { SecureRef } from "@genesiscz/utils/security/SecureRef";
import { isSecureRef } from "@genesiscz/utils/security/SecureRef";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";

/** The name of this machine's own store, in `--store` and `store use`; no joined store takes it. */
export const LOCAL_STORE = "local";

/** A name is one part of a vault path and a flag value. */
export const STORE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

const storeSchema = z.looseObject({
    url: z.string().min(1),
    token: z.custom<SecureRef>(isSecureRef, { message: "token must be a vault reference" }),
    device: z.string(),
    /** The handle of the person this machine joined as. */
    person: z.string(),
    joinedTs: z.string(),
});

const storesSchema = z.looseObject({
    version: z.literal(1),
    stores: z.record(z.string(), storeSchema),
    projects: z.record(z.string(), z.looseObject({ store: z.string().min(1) })),
});

export type StoreEntry = z.infer<typeof storeSchema>;
export type StoresFile = z.infer<typeof storesSchema>;
export type LoadedStores = { kind: "ok"; file: StoresFile } | { kind: "broken"; reason: string };

export function storesPath(): string {
    return genesisToolsDir("work", "stores.json");
}

/**
 * The vault path of the device token of one join. Each join has its own, so the address and the token pointer of one
 * read of the file stay a pair: a call that waited across a leave and a new join of the name finds no token, never the
 * token of the new server.
 */
export function storeTokenPath(name: string, join: string): string {
    return `work/stores/${name}/${join}/token`;
}

export function emptyStores(): StoresFile {
    return { version: 1, stores: {}, projects: {} };
}

/** The parsed file in today's shape. Version 1 is the first, so there is nothing older to move. */
export function migrateStores(raw: unknown): LoadedStores {
    const parsed = storesSchema.safeParse(raw);

    if (parsed.success) {
        return { kind: "ok", file: parsed.data };
    }

    const issue = parsed.error.issues[0];
    return { kind: "broken", reason: `${issue?.path.join(".") || "the file"}: ${issue?.message ?? "wrong shape"}` };
}

/** Reads only; a broken file is reported, never taken as "no stores". */
export function loadStores(path: string = storesPath()): LoadedStores {
    if (!existsSync(path)) {
        return { kind: "ok", file: emptyStores() };
    }

    try {
        return migrateStores(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
    } catch (error) {
        return { kind: "broken", reason: error instanceof Error ? error.message : String(error) };
    }
}

/** A join holds the name while the server answers, which has its own 30 s deadline. */
const NAME_LOCK_WAIT_MS = 90_000;

/**
 * Holds one store name while a join or a leave changes what it names, the vault token included. It is not the file's
 * lock, which `updateStores` takes inside.
 */
export async function withStoreNameLock<T>(
    name: string,
    run: () => Promise<T>,
    path: string = storesPath()
): Promise<T> {
    mkdirSync(dirname(path), { recursive: true });
    return withFileLock(`${path}.name-${encodeURIComponent(name)}.lock`, run, NAME_LOCK_WAIT_MS);
}

/** The projects that are bound to a server store, by the name of the store. */
export function boundStores(file: StoresFile): Map<string, string[]> {
    const stores = new Map<string, string[]>();

    for (const [project, { store }] of Object.entries(file.projects)) {
        if (store !== LOCAL_STORE) {
            stores.set(store, [...(stores.get(store) ?? []), project]);
        }
    }

    return stores;
}

/** One change of the file under its lock. A broken file is never written over. */
export async function updateStores(change: (file: StoresFile) => void, path: string = storesPath()): Promise<void> {
    mkdirSync(dirname(path), { recursive: true });
    await withFileLock(`${path}.lock`, async () => {
        const loaded = loadStores(path);

        if (loaded.kind === "broken") {
            throw new Error(`${path} does not read (${loaded.reason}); fix or move it first.`);
        }

        change(loaded.file);
        atomicWriteFileSync(path, `${SafeJSON.stringify(loaded.file, null, 2)}\n`, { mode: 0o600 });
    });
}
