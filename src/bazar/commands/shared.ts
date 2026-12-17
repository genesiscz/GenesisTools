import { dirname, join, resolve } from "node:path";
import { loadBazarConfig } from "@app/bazar/lib/config/load";
import type { BazarConfig, ProfileConfig } from "@app/bazar/lib/config/types";
import type { AnyProfile } from "@app/bazar/lib/engine/types";
import type { WindowSpec } from "@app/bazar/lib/engine/windows";
import { PROFILES } from "@app/bazar/lib/profiles/index";
import { type BazarDb, bazarDbPath, openBazarDb } from "@app/bazar/lib/store/db";
import { isInteractive } from "@genesiscz/utils/cli";
import { suggestEnumFlag } from "@genesiscz/utils/cli/executor";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { parseSince } from "@genesiscz/utils/date";
import { requireDuration } from "@genesiscz/utils/format";
import { logger, out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { Storage } from "@genesiscz/utils/storage/storage";

const log = logger.child({ component: "bazar:cli" });

export const PROFILE_IDS: readonly string[] = Object.keys(PROFILES);

export interface ProfileContext {
    id: string;
    profile: AnyProfile;
    config: BazarConfig;
    profileConfig: ProfileConfig;
    targets: string[];
    /** The sources this profile reads (its query keys). */
    sources: string[];
}

function profileById(id: string): AnyProfile | null {
    const entry = Object.entries(PROFILES).find(([key]) => key === id);
    return entry ? entry[1] : null;
}

/**
 * A closed value set flag: TTY with no value prompts, a non-TTY or a wrong value prints the possible values and
 * sets exit code 1 (returns null).
 */
export async function enumFlag(input: {
    flag: string;
    given: string | boolean | undefined;
    values: readonly string[];
    subcommand: string[];
    fallback?: string;
}): Promise<string | null> {
    const given = typeof input.given === "string" ? input.given : undefined;

    if (given !== undefined && input.values.includes(given)) {
        return given;
    }

    // Only an omitted flag takes the fallback: a bare flag (true) asks, an empty value is wrong.
    if (input.given === undefined && input.fallback !== undefined) {
        return input.fallback;
    }

    if (given === undefined && isInteractive()) {
        const picked = await p.select({
            message: `${input.flag}`,
            options: input.values.map((v) => ({ value: v, label: v })),
        });
        return typeof picked === "string" ? picked : null;
    }

    out.log.error(suggestEnumFlag("tools bazar", input.flag, input.values, { subcommand: input.subcommand, given }));
    process.exitCode = 1;
    return null;
}

export async function resolveProfile(input: {
    given: string | boolean | undefined;
    subcommand: string[];
}): Promise<ProfileContext | null> {
    const id = await enumFlag({
        flag: "--profile",
        given: input.given,
        values: PROFILE_IDS,
        subcommand: input.subcommand,
        fallback: PROFILE_IDS.length === 1 ? PROFILE_IDS[0] : undefined,
    });

    if (!id) {
        return null;
    }

    const profile = profileById(id);
    const config = await loadBazarConfig();
    const profileConfig = config.profiles[id];

    if (!profile || !profileConfig) {
        out.log.error(`Profile "${id}" has no config entry. Run: ${toolCommand("bazar config path")}`);
        process.exitCode = 1;
        return null;
    }

    return {
        id,
        profile,
        config,
        profileConfig,
        targets: profileConfig.targets ?? [...profile.targets],
        sources: Object.keys(profileConfig.queries),
    };
}

export interface WindowFlags {
    cursor?: string;
    runs?: string;
    since?: string;
    sinceRun?: string;
}

/** --cursor | --runs | --since (a duration like 36h, or a time) | --since-run. Null after printing the error. */
export function windowFromFlags(flags: WindowFlags, fallback: WindowSpec, now: Date): WindowSpec | null {
    const given = [flags.cursor, flags.runs, flags.since, flags.sinceRun].filter((v) => v !== undefined);

    if (given.length > 1) {
        out.log.error("Use one of --cursor, --runs, --since, --since-run.");
        process.exitCode = 1;
        return null;
    }

    if (flags.cursor !== undefined) {
        return { mode: "cursor", name: flags.cursor };
    }

    if (flags.runs !== undefined) {
        const n = parseCount({ flag: "--runs", value: flags.runs, min: 1 });
        return n === null ? null : { mode: "runs", n };
    }

    if (flags.sinceRun !== undefined) {
        const runId = parseCount({ flag: "--since-run", value: flags.sinceRun, min: 0 });
        return runId === null ? null : { mode: "sinceRun", runId };
    }

    if (flags.since !== undefined) {
        const cutoff = sinceCutoff(flags.since, now);

        if (!cutoff) {
            out.log.error(`--since takes a duration (36h, 2d) or a time (2026-11-29T08:00), got "${flags.since}".`);
            process.exitCode = 1;
            return null;
        }

        return { mode: "since", cutoff };
    }

    return fallback;
}

/**
 * A whole decimal number from a CLI flag, from min up to max. The whole token must be digits ("1.5", "12x" and "-1"
 * are refused), so a negative SQL LIMIT, which SQLite reads as no limit, never reaches a query. Null after the error.
 */
export function parseCount(input: { flag: string; value: string; min: number; max?: number }): number | null {
    const token = input.value.trim();
    const n = /^\d+$/.test(token) ? Number(token) : Number.NaN;

    if (!Number.isSafeInteger(n) || n < input.min || (input.max !== undefined && n > input.max)) {
        const range = input.max === undefined ? `at least ${input.min}` : `from ${input.min} to ${input.max}`;
        out.log.error(`${input.flag} takes a whole number ${range}, got "${input.value}".`);
        process.exitCode = 1;
        return null;
    }

    return n;
}

function sinceCutoff(value: string, now: Date): Date | null {
    if (/^\d+\s*[a-z]/i.test(value.trim()) && !/^\d{4}-/.test(value.trim())) {
        try {
            return new Date(now.getTime() - requireDuration(value));
        } catch (err) {
            log.debug({ err, value }, "--since is not a duration; trying a time");
        }
    }

    return parseSince(value, now);
}

/** Readers open read-only and never write (diagnostics rule). */
export function openReader(path?: string): BazarDb {
    return openBazarDb({ path: path ?? bazarDbPath(), readonly: true });
}

export function openWriter(path?: string): BazarDb {
    return openBazarDb({ path: path ?? bazarDbPath() });
}

/**
 * Request files stay beside their index rows: the default database uses the default request root (undefined), another
 * database a requests/ folder next to it, so a prune of one never deletes the files the other indexes.
 */
export function requestLogRootFor(dbPath?: string): string | undefined {
    if (dbPath === undefined || resolve(dbPath) === resolve(bazarDbPath())) {
        return undefined;
    }

    return join(dirname(resolve(dbPath)), "requests");
}

/** The run lock: a verdict, a cursor move and a detail fetch never write events among a running run's events. */
export async function withRunLock<T>(fn: () => Promise<T>): Promise<T> {
    return new Storage("bazar").withFileLock({ file: toolDataDir("bazar", "run"), fn, timeout: 120_000 });
}

export function parseList(value: string | undefined): string[] | undefined {
    if (value === undefined) {
        return undefined;
    }

    return value
        .split(",")
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
}

export function localTime(iso: string | null): string {
    if (!iso) {
        return "-";
    }

    return new Date(iso).toLocaleString("cs-CZ", { timeZone: "Europe/Prague" });
}
