import { type AccountProviderAlias, isAccountProviderAlias } from "@genesiscz/utils/ai/providers/alias-list";
import { parseDuration } from "@genesiscz/utils/format";
import { activeSessions } from "./active";
import { readWatchSource } from "./source";
import {
    DEFAULT_WATCH_WINDOW,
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
    const source = await readWatchSource({ hours: Math.max(1, filter.sinceMs / 3_600_000), prefer: filter.prefer });
    const now = Date.now();
    return {
        generatedAt: new Date(now).toISOString(),
        origin: source.origin,
        sinceMs: filter.sinceMs,
        sessions: activeSessions({ ...filter, source, now }),
    };
}
