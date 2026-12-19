import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { ActiveSession } from "@genesiscz/utils/agent-sessions/types";
import { SafeJSON } from "@genesiscz/utils/json";
import { hookDiag } from "../log";
import { activeSessionsPath } from "../paths";
import { assertPrivateFile } from "./private-dir";

/**
 * How long one answer of "which sessions are at work" serves the hook processes after it. Asking every harness costs
 * about 1 ms for Claude and Codex and 6 to 17 ms for Grok (one stat per session folder; 970 folders, measured
 * 2026-12-16), and a code-mode script runs several Bash calls a second, each in a process of its own. Short, because a
 * thread that starts writing after the snapshot is seen only once it expires.
 */
export const SNAPSHOT_TTL_MS = 2_000;

/** How far back a snapshot reaches, so it serves every call that began within the last minute and a half. */
const SNAPSHOT_REACH_MS = 120_000;

interface Snapshot {
    at: number;
    from: number;
    sessions: ActiveSession[];
}

function isSnapshot(value: unknown): value is Snapshot {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    return (
        "at" in value &&
        typeof value.at === "number" &&
        "from" in value &&
        typeof value.from === "number" &&
        "sessions" in value &&
        Array.isArray(value.sessions)
    );
}

/**
 * The sessions that worked at or after `since`: from a snapshot younger than `SNAPSHOT_TTL_MS` that reaches back that
 * far, else asked again (`read`, from the earlier of `since` and two minutes ago) and kept for the next calls.
 */
export function activeSessionsSince({
    since,
    read,
    now = Date.now(),
    path = activeSessionsPath(),
}: {
    since: number;
    read: (from: number) => ActiveSession[];
    now?: number;
    path?: string;
}): ActiveSession[] {
    const held = readSnapshot(path);

    if (held !== null && now >= held.at && now - held.at < SNAPSHOT_TTL_MS && held.from <= since) {
        return held.sessions.filter((session) => session.at >= since);
    }

    const from = Math.min(since, now - SNAPSHOT_REACH_MS);
    const sessions = read(from);
    writeSnapshot(path, { at: now, from, sessions });

    return sessions.filter((session) => session.at >= since);
}

function readSnapshot(path: string): Snapshot | null {
    try {
        // A shared temp tree: another user's planted file or a link is refused, never followed.
        assertPrivateFile(path);
        const value: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });

        return isSnapshot(value) ? value : null;
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            hookDiag("Could not read the active-session snapshot", { err, path });
        }

        return null;
    }
}

function writeSnapshot(path: string, snapshot: Snapshot): void {
    const staged = `${path}.${process.pid}`;

    try {
        assertPrivateFile(path);
        assertPrivateFile(staged);
        writeFileSync(staged, SafeJSON.stringify(snapshot), { mode: 0o600 });
        renameSync(staged, path);
    } catch (err) {
        hookDiag("Could not write the active-session snapshot", { err, path });
    }
}
