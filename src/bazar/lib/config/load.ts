import { DEFAULT_CONFIG, DEFAULT_PROFILE_NOTIFY } from "@app/bazar/lib/config/defaults";
import type { BazarConfig, GlobalConfig, ProfileConfig, SourceConfig } from "@app/bazar/lib/config/types";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage/storage";

const log = logger.child({ component: "bazar:config" });

export function bazarStorage(): Storage {
    return new Storage("bazar");
}

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Deep merge: plain objects merge key by key, everything else (arrays included) is replaced by the override. */
function merge<T>(base: T, override: unknown): T {
    if (override === undefined) {
        return base;
    }

    if (isObj(base)) {
        if (!isObj(override)) {
            log.warn({ override }, "bazar config: an object key holds a non-object; the default stays");
            return base;
        }

        const out: Obj = { ...base };

        for (const [key, value] of Object.entries(override)) {
            out[key] = key in out ? merge(out[key], value) : value;
        }

        return out as T;
    }

    if (base === undefined || base === null) {
        return override as T;
    }

    if (Array.isArray(base) !== Array.isArray(override) || typeof base !== typeof override) {
        log.warn({ override }, "bazar config: a value has the wrong type; the default stays");
        return base;
    }

    return override as T;
}

/**
 * Pure and idempotent: any older or partial shape becomes the current one, and a second pass changes nothing.
 * Defaults fill what is missing; a key the user set wins. Sources and profiles the user removed stay removed only
 * when they set enabled: false (a missing key falls back to its default).
 */
export function migrateBazarConfig(raw: unknown): BazarConfig {
    const input: Obj = isObj(raw) ? raw : {};
    const global = merge<GlobalConfig>(DEFAULT_CONFIG.global, input.global);
    const sources: Record<string, SourceConfig> = {};
    const rawSources = isObj(input.sources) ? input.sources : {};

    for (const id of new Set([...Object.keys(DEFAULT_CONFIG.sources), ...Object.keys(rawSources)])) {
        const fallback: SourceConfig = DEFAULT_CONFIG.sources[id] ?? { enabled: true };
        sources[id] = merge<SourceConfig>(fallback, rawSources[id]);
    }

    const profiles: Record<string, ProfileConfig> = {};
    const rawProfiles = isObj(input.profiles) ? input.profiles : {};

    for (const id of new Set([...Object.keys(DEFAULT_CONFIG.profiles), ...Object.keys(rawProfiles)])) {
        const fallback: ProfileConfig = DEFAULT_CONFIG.profiles[id] ?? {
            enabled: true,
            queries: {},
            notify: DEFAULT_PROFILE_NOTIFY,
        };
        profiles[id] = merge<ProfileConfig>(fallback, rawProfiles[id]);
    }

    return { schemaVersion: 1, global, sources, profiles };
}

/** The read path: loads and migrates in memory, never writes a migration back. */
export async function loadBazarConfig(storage: Storage = bazarStorage()): Promise<BazarConfig> {
    const raw = await storage.getConfig<Obj>();
    log.debug({ path: storage.getConfigPath(), found: raw !== null }, "bazar config loaded");
    return migrateBazarConfig(raw);
}

export async function setBazarConfigValue(input: { key: string; value: unknown; storage?: Storage }): Promise<void> {
    const storage = input.storage ?? bazarStorage();
    await storage.setConfigValue(input.key, input.value);
}

/** Reads one dotted key of the migrated config. */
export function configValueAt(config: BazarConfig, key: string): unknown {
    let cursor: unknown = config;

    for (const part of key.split(".")) {
        if (!isObj(cursor)) {
            return undefined;
        }

        cursor = cursor[part];
    }

    return cursor;
}
