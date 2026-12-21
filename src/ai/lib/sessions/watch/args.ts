import { type AccountProviderAlias, isAccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { parseDuration } from "@genesiscz/utils/format";
import { activeSessions } from "./active";
import { readWatchSource } from "./source";
import {
    DEFAULT_WATCH_WINDOW,
    isWatchStateId,
    WATCH_SOURCES,
    type WatchOrigin,
    type WatchSessionView,
    type WatchSourcePreference,
} from "./types";

/** The flags `ai sessions active` and `ai sessions watch` share, as the CLI and the hub door read them. */
export interface SessionsFilterFlags {
    since?: string;
    provider?: string;
    excludeHost?: string;
    includeHost?: string;
    excludeSession?: string;
    source?: string;
}

export interface SessionsFilter {
    sinceMs: number;
    providers?: AccountProviderAlias[];
    excludeHosts?: string[];
    includeHosts?: string[];
    excludeSessions?: string[];
    prefer: WatchSourcePreference;
}

function list(value: string | undefined): string[] | undefined {
    const items = value
        ?.split(",")
        .map((item) => item.trim())
        .filter(Boolean);
    return items && items.length > 0 ? items : undefined;
}

/** The flags as a filter; throws a message the CLI prints for a value it cannot read. */
export function sessionsFilter(flags: SessionsFilterFlags): SessionsFilter {
    const sinceMs = parseDuration(flags.since ?? DEFAULT_WATCH_WINDOW);
    if (!(sinceMs > 0)) {
        throw new Error(`--since takes a duration such as 20m, 2h or 1d, not "${flags.since}"`);
    }

    const providers = list(flags.provider);
    const unknown = providers?.filter((provider) => !isAccountProviderAlias(provider));
    if (unknown && unknown.length > 0) {
        throw new Error(`--provider takes claude, codex or grok, not "${unknown.join(", ")}"`);
    }

    const prefer = (flags.source ?? "auto") as WatchSourcePreference;
    if (!(WATCH_SOURCES as readonly string[]).includes(prefer)) {
        throw new Error(`--source takes ${WATCH_SOURCES.join(", ")}, not "${flags.source}"`);
    }

    return {
        sinceMs,
        providers: providers?.filter(isAccountProviderAlias),
        excludeHosts: list(flags.excludeHost),
        includeHosts: list(flags.includeHost),
        excludeSessions: list(flags.excludeSession),
        prefer,
    };
}

export interface ActiveSessionsResult {
    generatedAt: string;
    origin: WatchOrigin;
    sinceMs: number;
    sessions: WatchSessionView[];
}

/** `ai sessions active --json`: the same answer from the CLI and from the hub server's door. */
export async function activeSessionsResult(filter: SessionsFilter): Promise<ActiveSessionsResult> {
    const source = await readWatchSource({ prefer: filter.prefer });
    const now = Date.now();
    return {
        generatedAt: new Date(now).toISOString(),
        origin: source.origin,
        sinceMs: filter.sinceMs,
        sessions: activeSessions({ ...filter, source, now }),
    };
}

/** The filter flags as argv pairs, for the hub server's doors (which read the CLI's own argv). */
export function filterArgv(flags: SessionsFilterFlags): string[] {
    const pairs: Array<[string, string | undefined]> = [
        ["--since", flags.since],
        ["--provider", flags.provider],
        ["--exclude-host", flags.excludeHost],
        ["--include-host", flags.includeHost],
        ["--exclude-session", flags.excludeSession],
        ["--source", flags.source],
    ];
    return pairs.flatMap(([flag, value]) => (value !== undefined ? [flag, value] : []));
}

/** The flags `ai sessions watch` adds, as the CLI and its stream door read them. */
export interface WatchRunFlags extends SessionsFilterFlags {
    stateId?: string;
    batch?: string;
    tick?: string;
    until?: string;
}

export interface WatchRunSettings extends SessionsFilter {
    stateId?: string;
    batch: number;
    tickMs: number;
    untilMs: number;
}

/** `--until` also takes whole milliseconds ("1500ms"): a reconnect passes on exactly the time that is left. */
function untilMillis(value: string): number {
    const millis = /^(\d+)ms$/.exec(value.trim())?.[1];

    return millis === undefined ? parseDuration(value) : Number(millis);
}

/** The watch's flags as settings; throws a message the CLI prints for a value it cannot read. */
export function watchRunSettings(flags: WatchRunFlags): WatchRunSettings {
    const batch = Number(flags.batch ?? "10");
    const tickMs = parseDuration(flags.tick ?? "2s");
    const untilMs = flags.until !== undefined ? untilMillis(flags.until) : 0;

    if (!Number.isInteger(batch) || batch < 1) {
        throw new Error(`--batch takes a whole number above 0, not "${flags.batch}"`);
    }

    if (!(tickMs >= 500)) {
        throw new Error(`--tick takes a duration of at least 500ms, not "${flags.tick}"`);
    }

    // parseDuration reads an unknown value as 0, which the loop would take for "no deadline".
    if (flags.until !== undefined && !(untilMs > 0)) {
        throw new Error(`--until takes a duration such as 30m, not "${flags.until}"`);
    }

    if (flags.stateId !== undefined && !isWatchStateId(flags.stateId)) {
        throw new Error(`--state-id takes letters, digits, "_", "." and "-" only, not "${flags.stateId}"`);
    }

    return {
        ...sessionsFilter(flags),
        ...(flags.stateId ? { stateId: flags.stateId } : {}),
        batch,
        tickMs,
        untilMs,
    };
}

/** The argv of the same watch in its jsonl form: what the hub server's stream door matches. */
export function watchStreamArgv(flags: WatchRunFlags): string[] {
    const extra: Array<[string, string | undefined]> = [
        ["--state-id", flags.stateId],
        ["--batch", flags.batch],
        ["--tick", flags.tick],
        ["--until", flags.until],
    ];
    return [
        "ai",
        "sessions",
        "watch",
        "--format",
        "jsonl",
        ...filterArgv(flags),
        ...extra.flatMap(([flag, value]) => (value !== undefined ? [flag, value] : [])),
    ];
}
