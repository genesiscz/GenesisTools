/**
 * Codex's 'activeSince': the thread database ('state_<n>.sqlite', `fromStateDb`) when the home has one. Without it: a
 * rollout lives in '<home>/sessions/YYYY/MM/DD/' under the local date its thread started, and every turn appends to it,
 * so a rollout written at or after 'since' is a thread at work. Its first record ('session_meta') names the thread id
 * and its working folder. A thread can run for weeks and an append moves no folder's mtime, so no date bounds the scan:
 * every day folder is listed, one 'stat' per rollout, and a head read only for the active ones. Measured 2026-12-17 on
 * a development Mac, one run: 159 rollouts in 149 day folders over three homes, the listing 8.2 ms and the stats
 * 1.4 ms (about 8 µs each). It runs only for a home without a readable database, at most once per active-session
 * snapshot. A file it cannot read is skipped; a failure other than a missing file is logged.
 */
import { Database } from "bun:sqlite";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { codexHomesWithLegacy } from "@genesiscz/utils/providers/session-paths";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import type { ActiveSession, ActiveSessionsRead } from "../types";

/** A first record holds the session metadata and is mostly a few KB; a longer one is read again at the full size. */
const FIRST_READ_BYTES = 64 * 1024;
const HEAD_BYTES = 512 * 1024;

/** The names in `folder` that match `pattern`; none when the folder does not exist. */
function namesIn(folder: string, pattern: RegExp): string[] {
    try {
        return readdirSync(folder).filter((name) => pattern.test(name));
    } catch (err) {
        if (!isMissingFileError(err)) {
            logger.debug({ err, folder }, "[active] a Codex sessions folder is not readable");
        }

        return [];
    }
}

/** Every day folder of a home's sessions ('YYYY/MM/DD'), the oldest first. */
function dayFolders(sessions: string): string[] {
    return namesIn(sessions, /^\d{4}$/).flatMap((year) =>
        namesIn(join(sessions, year), /^\d{2}$/).flatMap((month) =>
            namesIn(join(sessions, year, month), /^\d{2}$/).map((day) => join(sessions, year, month, day))
        )
    );
}

/** The 'session_meta' record at the head of a rollout: the thread id and its folder; null when the head is not one. */
function headOf(path: string): { id: string; cwd: string } | null {
    let fd: number | undefined;

    try {
        fd = openSync(path, "r");
        let buffer = Buffer.alloc(FIRST_READ_BYTES);
        let read = readSync(fd, buffer, 0, buffer.length, 0);

        if (buffer.subarray(0, read).indexOf(10) < 0 && read === buffer.length) {
            buffer = Buffer.alloc(HEAD_BYTES);
            read = readSync(fd, buffer, 0, buffer.length, 0);
        }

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
    } catch (err) {
        // A head cut mid-record (a first record over HEAD_BYTES) or a file that went away: no folder to report.
        if (!isMissingFileError(err)) {
            logger.debug({ err, path }, "[active] a Codex rollout head is not readable");
        }

        return null;
    } finally {
        if (fd !== undefined) {
            closeSync(fd);
        }
    }
}

/** The thread database the Codex app keeps in its home (`state_<n>.sqlite`, the highest n); null when there is none. */
function stateDbOf(home: string): string | null {
    let names: string[];

    try {
        names = readdirSync(home);
    } catch (err) {
        // No such home on this Mac.
        if (!isMissingFileError(err)) {
            logger.debug({ err, home }, "[active] a Codex home is not readable");
        }

        return null;
    }

    const newest = names
        .flatMap((name) => {
            const match = /^state_(\d+)\.sqlite$/.exec(name);
            return match ? [{ version: Number(match[1]), name }] : [];
        })
        .sort((a, b) => b.version - a.version)[0];

    return newest ? join(home, newest.name) : null;
}

/**
 * The threads the database says worked at or after `since`, with their folders: one indexed query (`updated_at` moves
 * with every rollout write, checked 2026-12-16 on 12 threads to the second), and it covers a thread whose rollout sits
 * in the folder of a day weeks ago. Null when it cannot be read; the folder scan answers then.
 */
function fromStateDb(path: string, since: number): ActiveSession[] | null {
    let db: Database | undefined;

    try {
        db = new Database(path, { readonly: true });
        const rows = db
            .query<{ id: string; cwd: string; at: number | null; updated: number }, [number]>(
                "SELECT id, cwd, updated_at_ms AS at, updated_at AS updated FROM threads WHERE updated_at >= ? AND archived = 0"
            )
            .all(Math.floor(since / 1000));

        return rows.flatMap((row) => {
            const at = row.at ?? row.updated * 1000;
            return at >= since ? [{ sessionId: row.id, cwd: row.cwd, at }] : [];
        });
    } catch (err) {
        // An older layout without these columns, or a database the app holds locked: the folder scan answers.
        logger.debug({ err, path }, "[active] the Codex thread database is not readable; the folders answer");

        return null;
    } finally {
        db?.close();
    }
}

export function codexActiveSince(since: number, homes: readonly string[] = codexHomesWithLegacy()): ActiveSessionsRead {
    const sessions: ActiveSession[] = [];

    for (const home of homes) {
        const db = stateDbOf(home);
        const fromDb = db === null ? null : fromStateDb(db, since);

        if (fromDb !== null) {
            sessions.push(...fromDb);
            continue;
        }

        for (const folder of dayFolders(join(home, "sessions"))) {
            for (const name of namesIn(folder, /^rollout-.*\.jsonl$/)) {
                const path = join(folder, name);
                let mtime: number;

                try {
                    mtime = statSync(path).mtimeMs;
                } catch (err) {
                    // Archived or removed between the listing and the stat.
                    if (!isMissingFileError(err)) {
                        logger.debug({ err, path }, "[active] a Codex rollout is not readable");
                    }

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
