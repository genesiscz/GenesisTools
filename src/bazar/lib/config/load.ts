import { DEFAULT_CONFIG, DEFAULT_PROFILE_NOTIFY } from "@app/bazar/lib/config/defaults";
import type { BazarConfig, GlobalConfig, ProfileConfig, SourceConfig } from "@app/bazar/lib/config/types";
import { EVENT_KINDS } from "@app/bazar/lib/types";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage/storage";
import { z } from "zod";

const log = logger.child({ component: "bazar:config" });

export function bazarStorage(): Storage {
    return new Storage("bazar");
}

type Obj = Record<string, unknown>;

/** Keys that would reach an object's prototype when assigned. A config key with one of these names is refused. */
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isObj(value: unknown): value is Obj {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Deep merge: plain objects merge key by key, everything else (arrays included) is replaced by the override. */
function merge<T>(input: { base: T; override: unknown; path: string; problems: string[] }): T {
    const { base, override, path, problems } = input;

    if (override === undefined) {
        return base;
    }

    if (isObj(base)) {
        if (!isObj(override)) {
            problems.push(`${path}: an object key holds a non-object; the default stays`);
            return base;
        }

        const out: Obj = { ...base };

        for (const [key, value] of Object.entries(override)) {
            if (UNSAFE_KEYS.has(key)) {
                problems.push(`${path}.${key}: a reserved key name; it is ignored`);
                continue;
            }

            out[key] = Object.hasOwn(out, key)
                ? merge({ base: out[key], override: value, path: `${path}.${key}`, problems })
                : value;
        }

        return out as T;
    }

    if (base === undefined || base === null) {
        return override as T;
    }

    if (Array.isArray(base) !== Array.isArray(override) || typeof base !== typeof override) {
        problems.push(`${path}: a value has the wrong type; the default stays`);
        return base;
    }

    return override as T;
}

const count = z.number().nonnegative();
const sourceShape = z.looseObject({
    enabled: z.boolean(),
    route: z.string().min(1).optional(),
    pacing: z.looseObject({ minGapMs: count, jitterMs: count, cooldownMinutes: count }).partial().optional(),
    sweep: z.looseObject({ everyMinutes: count, fullEveryMinutes: count }).partial().optional(),
    // The source parses its own options.
    options: z.unknown().optional(),
});
const notifyRuleShape = z.looseObject({
    id: z.string().min(1),
    events: z.array(z.enum(EVENT_KINDS)),
    classes: z.array(z.string()),
    minConfidence: z.number().optional(),
    price: z.looseObject({ maxCzk: count.optional(), includeUnknown: z.boolean() }).optional(),
    minDropPercent: z.number().optional(),
    timeSensitive: z.boolean().optional(),
});
const profileShape = z.looseObject({
    enabled: z.boolean(),
    targets: z.array(z.string()).optional(),
    // Each query is in its source's own shape; the source parses it.
    queries: z.record(z.string(), z.array(z.unknown())),
    bands: z.record(z.string(), z.looseObject({ minCzk: count, maxCzk: count })).optional(),
    notify: z.looseObject({
        rules: z.array(notifyRuleShape),
        throttle: z.looseObject({}),
        health: z.looseObject({}),
    }),
});

/**
 * The shared shape the merge cannot check (array contents, keys the default does not have). A rule that fails is
 * dropped on its own; any other field that fails goes back to its default. Source options and queries are left to the
 * source.
 */
function repair<T extends object>(input: {
    value: T;
    fallback: T;
    shape: z.ZodType;
    path: string;
    problems: string[];
}): T {
    const { shape, path, problems } = input;
    const value: Obj = Object.fromEntries(Object.entries(input.value));
    const fallback: Obj = Object.fromEntries(Object.entries(input.fallback));
    const notify = value.notify;

    if (isObj(notify) && Array.isArray(notify.rules)) {
        const rules = notify.rules.filter((rule, index) => {
            const ok = notifyRuleShape.safeParse(rule).success;

            if (!ok) {
                problems.push(`${path}.notify.rules.${index}: not a valid notify rule; it is dropped`);
            }

            return ok;
        });
        value.notify = { ...notify, rules };
    }

    const result = shape.safeParse(value);

    if (result.success) {
        return value as T;
    }

    for (const key of new Set(result.error.issues.map((issue) => String(issue.path[0] ?? "")))) {
        problems.push(`${path}.${key}: does not have the expected shape; the default stays`);

        if (Object.hasOwn(fallback, key)) {
            value[key] = fallback[key];
        } else {
            delete value[key];
        }
    }

    return value as T;
}

/**
 * Pure and idempotent: any older or partial shape becomes the current one, and a second pass changes nothing.
 * Defaults fill what is missing; a key the user set wins. Sources and profiles the user removed stay removed only
 * when they set enabled: false (a missing key falls back to its default).
 */
export function migrateBazarConfig(raw: unknown): BazarConfig {
    const { config, problems } = checkBazarConfig(raw);

    for (const problem of problems) {
        log.warn({ problem }, "bazar config: a value was not used");
    }

    return config;
}

/** The ids of a config map, defaults first; an id that would reach the prototype is reported and left out. */
function mapIds(input: { defaults: Obj; raw: Obj; path: string; problems: string[] }): string[] {
    const ids = new Set([...Object.keys(input.defaults), ...Object.keys(input.raw)]);
    return [...ids].filter((id) => {
        if (UNSAFE_KEYS.has(id)) {
            input.problems.push(`${input.path}.${id}: a reserved key name; it is ignored`);
            return false;
        }

        return true;
    });
}

/** migrateBazarConfig with every value it did not use named in problems, by its dotted path. */
export function checkBazarConfig(raw: unknown): { config: BazarConfig; problems: string[] } {
    const problems: string[] = [];
    const input: Obj = isObj(raw) ? raw : {};
    const global = merge<GlobalConfig>({
        base: DEFAULT_CONFIG.global,
        override: input.global,
        path: "global",
        problems,
    });
    const sources: Record<string, SourceConfig> = {};
    const rawSources = isObj(input.sources) ? input.sources : {};

    for (const id of mapIds({ defaults: DEFAULT_CONFIG.sources, raw: rawSources, path: "sources", problems })) {
        const path = `sources.${id}`;
        const fallback: SourceConfig = Object.hasOwn(DEFAULT_CONFIG.sources, id)
            ? DEFAULT_CONFIG.sources[id]
            : { enabled: true };
        const value = merge<SourceConfig>({ base: fallback, override: rawSources[id], path, problems });
        sources[id] = repair({ value, fallback, shape: sourceShape, path, problems });
    }

    const profiles: Record<string, ProfileConfig> = {};
    const rawProfiles = isObj(input.profiles) ? input.profiles : {};

    for (const id of mapIds({ defaults: DEFAULT_CONFIG.profiles, raw: rawProfiles, path: "profiles", problems })) {
        const path = `profiles.${id}`;
        const fallback: ProfileConfig = Object.hasOwn(DEFAULT_CONFIG.profiles, id)
            ? DEFAULT_CONFIG.profiles[id]
            : { enabled: true, queries: {}, notify: DEFAULT_PROFILE_NOTIFY };
        const value = merge<ProfileConfig>({ base: fallback, override: rawProfiles[id], path, problems });
        profiles[id] = repair({ value, fallback, shape: profileShape, path, problems });
    }

    return { config: { schemaVersion: 1, global, sources, profiles }, problems };
}

/** The read path: loads and migrates in memory, never writes a migration back. */
export async function loadBazarConfig(storage: Storage = bazarStorage()): Promise<BazarConfig> {
    const raw = await storage.getConfig<Obj>();
    log.debug({ path: storage.getConfigPath(), found: raw !== null }, "bazar config loaded");
    return migrateBazarConfig(raw);
}

/** The raw config with one dotted key set, built the way Storage.setConfigValue writes it, on a copy. */
function withValue(raw: Obj, parts: readonly string[], value: unknown): Obj {
    const out: Obj = structuredClone(raw);
    let cursor = out;

    for (const part of parts.slice(0, -1)) {
        const next = Object.hasOwn(cursor, part) ? cursor[part] : undefined;
        const child: Obj = isObj(next) ? next : {};
        cursor[part] = child;
        cursor = child;
    }

    cursor[parts[parts.length - 1]] = value;
    return out;
}

/**
 * Sets one dotted key after checking the result: a key part that is empty or would reach the prototype, or a value
 * that the load would not use (a notify rule without an id, a string where a number belongs), throws and writes nothing.
 */
export async function setBazarConfigValue(input: { key: string; value: unknown; storage?: Storage }): Promise<void> {
    const storage = input.storage ?? bazarStorage();
    const parts = input.key.split(".");

    if (parts.some((part) => part === "" || UNSAFE_KEYS.has(part))) {
        throw new Error(`bazar config: "${input.key}" is not a usable key`);
    }

    const raw = (await storage.getConfig<Obj>()) ?? {};
    const before = new Set(checkBazarConfig(raw).problems);
    const added = checkBazarConfig(withValue(raw, parts, input.value)).problems.filter((p) => !before.has(p));

    if (added.length > 0) {
        throw new Error(`bazar config: ${input.key} was not set: ${added.join("; ")}`);
    }

    await storage.setConfigValue(input.key, input.value);
}

/** Reads one dotted key of the migrated config. Only own keys count: "constructor" is no config value. */
export function configValueAt(config: BazarConfig, key: string): unknown {
    let cursor: unknown = config;

    for (const part of key.split(".")) {
        if (!isObj(cursor) || !Object.hasOwn(cursor, part)) {
            return undefined;
        }

        cursor = cursor[part];
    }

    return cursor;
}
