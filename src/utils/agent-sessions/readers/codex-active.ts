/**
 * Codex's 'activeSince': a rollout lives in '<home>/sessions/YYYY/MM/DD/' under the local date its thread started,
 * and every turn appends to it, so a rollout written at or after 'since' is a thread at work. Its first record
 * ('session_meta') names the thread id and its working folder. A thread can run for days, so the folders of the last
 * 'LOOKBACK_DAYS' days are listed; one 'stat' per rollout there, and a head read only for the active ones.
 * Hook path: no logger, a file it cannot read is skipped.
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { codexHomesWithLegacy } from "@genesiscz/utils/providers/session-paths";
import type { ActiveSession, ActiveSessionsRead } from "../types";

const LOOKBACK_DAYS = 7;
const DAY_MS = 86_400_000;
const HEAD_BYTES = 512 * 1024;

function dayFolder(sessions: string, at: number): string {
    const day = new Date(at);

    return join(
        sessions,
        String(day.getFullYear()),
        String(day.getMonth() + 1).padStart(2, "0"),
        String(day.getDate()).padStart(2, "0")
    );
}

/** The 'session_meta' record at the head of a rollout: the thread id and its folder; null when the head is not one. */
function headOf(path: string): { id: string; cwd: string } | null {
    let fd: number | undefined;

    try {
        fd = openSync(path, "r");
        const buffer = Buffer.alloc(HEAD_BYTES);
        const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
        const text = buffer.subarray(0, read).toString("utf8");
        const end = text.indexOf("\n");
        const record: unknown = SafeJSON.parse(end >= 0 ? text.slice(0, end) : text, { strict: true });

        if (typeof record !== "object" || record === null) {
            return null;
        }

        const { type, payload } = record as { type?: unknown; payload?: { id?: unknown; cwd?: unknown } };

        if (type !== "session_meta" || typeof payload?.id !== "string" || typeof payload.cwd !== "string") {
            return null;
        }

        return { id: payload.id, cwd: payload.cwd };
    } catch {
        // A head cut mid-record (a first record over HEAD_BYTES) or a file that went away: no folder to report.
        return null;
    } finally {
        if (fd !== undefined) {
            closeSync(fd);
        }
    }
}

export function codexActiveSince(
    since: number,
    homes: readonly string[] = codexHomesWithLegacy(),
    now = Date.now()
): ActiveSessionsRead {
    const sessions: ActiveSession[] = [];

    for (const home of homes) {
        const root = join(home, "sessions");
        const folders = new Set<string>();

        for (let at = Math.min(since, now) - LOOKBACK_DAYS * DAY_MS; at <= now + DAY_MS; at += DAY_MS) {
            folders.add(dayFolder(root, at));
        }

        for (const folder of folders) {
            let names: string[];

            try {
                names = readdirSync(folder);
            } catch {
                // No thread started on that day in this home.
                continue;
            }

            for (const name of names) {
                if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) {
                    continue;
                }

                const path = join(folder, name);
                let mtime: number;

                try {
                    mtime = statSync(path).mtimeMs;
                } catch {
                    // Archived or removed between the listing and the stat.
                    continue;
                }

                if (mtime < since) {
                    continue;
                }

                const head = headOf(path);

                if (head !== null) {
                    sessions.push({ sessionId: head.id, cwd: head.cwd, at: mtime });
                }
            }
        }
    }

    return { supported: true, sessions };
}
