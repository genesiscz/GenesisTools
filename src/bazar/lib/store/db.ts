import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { BAZAR_MIGRATIONS } from "@app/bazar/lib/store/migrations";
import type { BazarDB } from "@app/bazar/lib/store/schema";
import { createKyselyClient, type DatabaseClient } from "@genesiscz/utils/database/client";
import { logger } from "@genesiscz/utils/logger";
import { toolDataDir } from "@genesiscz/utils/storage/root";

export type BazarDb = DatabaseClient<BazarDB>;
/** The synchronous bun:sqlite handle every repo takes, so one BEGIN IMMEDIATE covers a whole read. */
export type Sql = Database;

const log = logger.child({ component: "bazar:db" });

export function bazarDbPath(): string {
    return toolDataDir("bazar", "bazar.db");
}

/**
 * Opens bazar.db. A writer migrates. A reader opens read-only and never writes; when the file does not exist yet it
 * gets an empty migrated in-memory store, so a fresh install answers "no runs" instead of creating the file.
 */
export function openBazarDb(options: { path?: string; readonly?: boolean } = {}): BazarDb {
    const path = options.path ?? bazarDbPath();
    const readonly = options.readonly ?? false;
    const inMemory = path === ":memory:";

    if (readonly && !inMemory && !existsSync(path)) {
        log.debug({ path }, "bazar.db does not exist yet; a reader gets an empty in-memory store");
        return openWriter(":memory:");
    }

    if (readonly && !inMemory) {
        log.debug({ path }, "opening bazar.db read-only");
        return createKyselyClient<BazarDB>({ path, readonly: true, pragmas: { busyTimeoutMs: 5000 } });
    }

    return openWriter(path);
}

function openWriter(path: string): BazarDb {
    log.debug({ path }, "opening bazar.db for writing");
    return createKyselyClient<BazarDB>({
        path,
        migrations: BAZAR_MIGRATIONS,
        migrationContext: { tableName: "bazar" },
        pragmas: { journalMode: "WAL", busyTimeoutMs: 10_000, foreignKeys: true },
    });
}

/** One BEGIN IMMEDIATE transaction: the write lock is taken up front, so a second writer waits instead of failing. */
export function immediate<T>(sql: Sql, fn: () => T): T {
    return sql.transaction(fn).immediate();
}

/** One deferred transaction: every read inside sees one database snapshot, and a read-only handle may open it. */
export function snapshot<T>(sql: Sql, fn: () => T): T {
    return sql.transaction(fn)();
}

export function nowIso(now: Date): string {
    return now.toISOString();
}
