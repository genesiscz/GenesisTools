/**
 * Claude's 'activeSince': the live-session registry ('<claude home>/sessions/<pid>.json') names each running
 * session's id, working folder, status and last update. A session counts when it is busy now or changed its entry at
 * or after 'since', and its process is alive; a parked entry (its conversation moved to a background job under a new
 * id) is frozen and never counts. A file it cannot read is skipped; a failure other than a missing file is logged.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { nativeHomePath } from "@genesiscz/utils/providers/session-paths";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import type { ActiveSession, ActiveSessionsRead } from "../types";

function field(entry: Record<string, unknown>, key: string): string | null {
    const value = entry[key];
    return typeof value === "string" && value !== "" ? value : null;
}

export function claudeActiveSince(
    since: number,
    dir: string = nativeHomePath("claude", "sessions")
): ActiveSessionsRead {
    let names: string[];

    try {
        names = readdirSync(dir);
    } catch (err) {
        // No registry folder: no Claude session runs on this machine. Any other failure hides sessions, so it is logged.
        if (!isMissingFileError(err)) {
            logger.debug({ err, dir }, "[active] the Claude session registry is not readable");
        }

        return { supported: true, sessions: [] };
    }

    const sessions: ActiveSession[] = [];

    for (const name of names) {
        if (!/^\d+\.json$/.test(name)) {
            continue;
        }

        let entry: unknown;

        try {
            entry = SafeJSON.parse(readFileSync(join(dir, name), "utf8"), { strict: true });
        } catch (err) {
            // The process exited between the listing and the read, or is writing its entry now.
            if (!isMissingFileError(err)) {
                logger.debug({ err, path: join(dir, name) }, "[active] a Claude session entry is not readable");
            }

            continue;
        }

        if (typeof entry !== "object" || entry === null) {
            continue;
        }

        const record = entry as Record<string, unknown>;
        const sessionId = field(record, "sessionId");
        const cwd = field(record, "cwd");
        const pid = typeof record.pid === "number" ? record.pid : null;
        const updatedAt = typeof record.updatedAt === "number" ? record.updatedAt : 0;
        const busy = field(record, "status") === "busy";

        if (!sessionId || !cwd || pid === null || field(record, "parkedJobId") !== null) {
            continue;
        }

        if ((!busy && updatedAt < since) || !isProcessAlive(pid)) {
            continue;
        }

        sessions.push({ sessionId, cwd, at: busy ? Date.now() : updatedAt });
    }

    return { supported: true, sessions };
}
