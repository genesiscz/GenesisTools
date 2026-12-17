/**
 * `work/server/config.json`: how `tools work serve` listens, the address people reach it at, the web clients it lets
 * in, and its identity providers. No secret is in it: a token lives in the vault and a code only in memory. A home that
 * has this file is a server host for every door (`hostHere()`).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { WEB_SERVICES } from "@genesiscz/utils/ui/dashboards";
import { z } from "zod";
import { workServerConfigPath } from "../../hosts/server";

const log = logger.child({ component: "work:serve" });

export const WORK_SERVER_CONFIG_VERSION = 1;

const workServerConfigSchema = z.object({
    version: z.literal(WORK_SERVER_CONFIG_VERSION),
    listen: z
        .object({
            host: z.string().min(1).default("127.0.0.1"),
            port: z.number().int().min(0).max(65_535).default(WEB_SERVICES["work-server"].port),
        })
        .prefault({}),
    /** The address people reach the server at; empty: the listen address. */
    publicUrl: z.string().default(""),
    clientOrigins: z.array(z.string().min(1)).default([]),
    trustProxy: z.boolean().default(false),
    client: z.object({ dir: z.string().min(1).nullable().default(null) }).prefault({}),
    identity: z
        .object({
            providers: z
                .object({
                    invite: z.object({ ttlMinutes: z.number().int().min(1).max(10_080).default(60) }).prefault({}),
                    passkey: z
                        .object({ enabled: z.boolean().default(true), rpName: z.string().min(1).default("Tools Work") })
                        .prefault({}),
                })
                .prefault({}),
        })
        .prefault({}),
});

export type WorkServerConfig = z.infer<typeof workServerConfigSchema>;

/** The config of a home that has none: loopback on the registry's port, no other client, both providers. */
export function defaultWorkServerConfig(): WorkServerConfig {
    return workServerConfigSchema.parse({ version: WORK_SERVER_CONFIG_VERSION });
}

/** Brings an older saved shape to the current one. Version 1 is the first, so this only fills the defaults. */
export function migrateWorkServerConfig(raw: unknown): WorkServerConfig {
    const object = raw !== null && typeof raw === "object" ? raw : {};
    return workServerConfigSchema.parse({ version: WORK_SERVER_CONFIG_VERSION, ...object });
}

/** The saved config, or null when this home has none. A file that does not parse throws: a server never guesses. */
export function readWorkServerConfig(path: string = workServerConfigPath()): WorkServerConfig | null {
    if (!existsSync(path)) {
        return null;
    }

    return migrateWorkServerConfig(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
}

export function writeWorkServerConfig(config: WorkServerConfig, path: string = workServerConfigPath()): void {
    mkdirSync(dirname(path), { recursive: true });
    atomicWriteFileSync(path, `${SafeJSON.stringify(workServerConfigSchema.parse(config), null, 4)}\n`);
    log.info({ path }, "work serve: the server config was saved");
}

/** The address people reach: the saved public address, else the address the process listens at. */
export function publicUrlOf(config: WorkServerConfig, listening: { host: string; port: number }): string {
    if (config.publicUrl !== "") {
        return config.publicUrl.replace(/\/+$/, "");
    }

    const host = listening.host === "0.0.0.0" || listening.host === "::" ? "127.0.0.1" : listening.host;
    return `http://${host.includes(":") ? `[${host}]` : host}:${listening.port}`;
}
