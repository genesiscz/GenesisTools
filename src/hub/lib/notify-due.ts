import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { NotifyItem, PrMemory } from "./notify";
import { type NotifyConfig, notifyDir, readNotifyConfig, repoIntervalMinutes, watchedRepoPaths } from "./notify-config";

// What the PR notifier remembers, and whether a watched repo is due. The daemon task asks this every minute, so this
// file loads nothing of the poll itself: most ticks end here.

const log = logger.child({ component: "hub/notify-due" });

/** A poll started a little early (the daemon's minute tick) still counts as due. */
export const DUE_SLACK_MS = 20_000;

/** The start of `PollReport.skipped` when no watched repo's cadence has come this tick. */
export const NOT_DUE = "not due";

export interface RepoStatus {
    /** The watched checkout this repo was polled through. */
    path?: string;
    failures: number;
    nextAt: string | null;
    lastOkAt: string | null;
    lastError: string | null;
    lastMs: number | null;
    viewer?: string | null;
    /** The last poll of this repo, successful or not; its cadence counts from here. */
    lastAttemptAt?: string;
}

export interface NotifyState {
    lastPollAt: string | null;
    prs: Record<string, PrMemory>;
    repos: Record<string, RepoStatus>;
    hosts: Record<string, { remaining: number; resetAt: string }>;
    recent: Array<NotifyItem & { at: string; posted: boolean }>;
    /** Host calls per poll, for the request-rate figure in `status`. */
    requests: Array<{ at: string; count: number }>;
    /** Watched checkout path to its project key, so a tick reads git facts only for the paths that are due. */
    pathKeys?: Record<string, string>;
}

export function emptyNotifyState(): NotifyState {
    return { lastPollAt: null, prs: {}, repos: {}, hosts: {}, recent: [], requests: [], pathKeys: {} };
}

export function notifyStatePath(dir = notifyDir()): string {
    return join(dir, "notify-state.json");
}

export function readNotifyState(path = notifyStatePath()): NotifyState {
    if (!existsSync(path)) {
        return emptyNotifyState();
    }

    try {
        const raw = SafeJSON.parse(readFileSync(path, "utf8"));
        return typeof raw === "object" && raw !== null ? { ...emptyNotifyState(), ...raw } : emptyNotifyState();
    } catch (err) {
        log.warn({ err, path }, "notify state unreadable; starting from a fresh baseline");
        return emptyNotifyState();
    }
}

/** A watched path is due when its project is unknown yet, or that project's cadence has come. */
export function pathDue(input: { config: NotifyConfig; state: NotifyState; path: string; now: Date }): boolean {
    const key = input.state.pathKeys?.[input.path];
    const status = key ? input.state.repos[key] : undefined;

    if (!key || !status?.lastAttemptAt) {
        return true;
    }

    const cadenceMs = repoIntervalMinutes(input.config, status.path ?? input.path) * 60_000;
    return input.now.getTime() - Date.parse(status.lastAttemptAt) >= cadenceMs - DUE_SLACK_MS;
}

/** Why this tick has nothing to poll, or null: a repo is due, none is watched, or the notifications are off. */
export function notDueYet({
    config = readNotifyConfig(),
    state = readNotifyState(),
    now = new Date(),
}: {
    config?: NotifyConfig;
    state?: NotifyState;
    now?: Date;
} = {}): string | null {
    const paths = watchedRepoPaths(config);

    if (!config.enabled || paths.length === 0 || paths.some((path) => pathDue({ config, state, path, now }))) {
        return null;
    }

    return `${NOT_DUE}: no watched repo's cadence has come (${paths.length} watched)`;
}
