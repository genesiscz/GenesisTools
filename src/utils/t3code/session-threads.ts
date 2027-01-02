import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PinHost } from "@genesiscz/utils/agent-sessions/pins";
import { databaseStamp } from "@genesiscz/utils/database/read-snapshot";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import { profiler } from "@genesiscz/utils/profile";
import { t3Home } from "@genesiscz/utils/t3code/thread-env";

const { log } = logger.scoped("t3code:threads");
const prof = profiler.scope("agent-context");

/** How long the read may wait on a T3 server mid-checkpoint: a session listing must not. */
const LOOKUP_BUDGET_MS = 150;

/** The thread that started a T3 Code thread, and T3's word for how they relate ("subagent" for `delegate_task`). */
export interface T3ThreadParent {
    id: string;
    relationship: string | null;
}

/** The T3 Code thread that runs one native session, and its parent when another thread started it. */
export interface T3SessionThread {
    threadId: string;
    parent: T3ThreadParent | null;
    /**
     * Epoch ms of the newest run T3 Code requested for this native session. Absent when T3 Code's state holds no run
     * of it, or has no table of runs (an older T3 Code): then a pin decides alone.
     */
    lastRunAt?: number;
}

/** The last complete read, by the state of T3's database file and its WAL. */
let remembered: { path: string; stamp: string; threads: Map<string, T3SessionThread> } | undefined;

interface ThreadRow {
    nativeId: string | null;
    threadId: string;
    parentThreadId: string | null;
    relationship: string | null;
}

/**
 * Every T3 Code thread that runs a native session (a Codex rollout id, a Claude session id), by that id, from T3's own
 * state database: `orchestration_v2_projection_provider_threads` names the native id, and the thread's lineage says
 * which thread started it (a `delegate_task` sub-agent). A Codex session T3 starts writes no SessionStart pin, so this
 * is the only record that it runs in T3 at all (2026-11-05: a "Cache critical" banner for each review sub-agent).
 *
 * One read-only query over every thread (202 threads in 1.5 to 2.7 ms, 2026-11-05), opened with `query_only` and a
 * busy budget, never in immutable mode (the server writes it live, in WAL mode). A missing file, a lock or a changed
 * schema answers an empty map, logged, never a guess. Local only: no server, no network.
 */
export function t3SessionThreads(homeDir: string = t3Home(env.getProcessEnv())): ReadonlyMap<string, T3SessionThread> {
    const path = join(homeDir, "userdata", "statev2.sqlite");
    const threads = new Map<string, T3SessionThread>();

    if (!existsSync(path)) {
        log.debug({ path }, "t3code: no T3 Code state database, so no session runs in a T3 thread");
        return threads;
    }

    // The stamp is taken before the read, so a commit during the read leaves a newer one and the next call reads again.
    let stamp: string;

    try {
        stamp = databaseStamp(path);
    } catch (error) {
        log.debug({ error, path }, "t3code: the T3 Code state cannot be read; no row is marked as a T3 thread");
        return threads;
    }

    if (remembered?.path === path && remembered.stamp === stamp) {
        return remembered.threads;
    }

    return prof.measure("t3code.sessionThreads", () => {
        let db: Database | undefined;

        try {
            db = new Database(path, { readonly: true });
            db.exec(`PRAGMA busy_timeout = ${LOOKUP_BUDGET_MS}`);
            db.exec("PRAGMA query_only = ON");
            const rows = db
                .query<ThreadRow, []>(
                    `SELECT json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS nativeId,
                            pt.thread_id AS threadId,
                            json_extract(t.payload_json, '$.lineage.parentThreadId') AS parentThreadId,
                            json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship
                       FROM orchestration_v2_projection_provider_threads pt
                       LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = pt.thread_id
                      WHERE json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL`
                )
                .all();

            for (const row of rows) {
                if (!row.nativeId) {
                    continue;
                }

                threads.set(row.nativeId, {
                    threadId: row.threadId,
                    parent: row.parentThreadId ? { id: row.parentThreadId, relationship: row.relationship } : null,
                });
            }

            if (addLastRuns(db, threads)) {
                remembered = { path, stamp, threads };
            }

            log.debug({ path, threads: threads.size }, "t3code: read the T3 Code threads of native sessions");
            return threads;
        } catch (error) {
            log.debug({ error, path }, "t3code: the T3 Code thread lookup failed; no row is marked as a T3 thread");
            return new Map();
        } finally {
            db?.close();
        }
    });
}

/**
 * Stamps each thread with the newest run T3 Code requested for its native session. Its own query: a state database
 * with no table of runs, or with another shape of it, still names the threads, and then a pin decides alone.
 */
function addLastRuns(db: Database, threads: Map<string, T3SessionThread>): boolean {
    try {
        const rows = db
            .query<{ nativeId: string | null; requestedAt: string | null }, []>(
                `SELECT json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') AS nativeId,
                        max(r.requested_at) AS requestedAt
                   FROM orchestration_v2_projection_provider_threads pt
                   JOIN orchestration_v2_projection_runs r ON r.provider_thread_id = pt.provider_thread_id
                  WHERE json_extract(pt.payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
                  GROUP BY pt.provider_thread_id`
            )
            .all();

        for (const row of rows) {
            const thread = row.nativeId ? threads.get(row.nativeId) : undefined;
            const at = row.requestedAt ? Date.parse(row.requestedAt) : Number.NaN;

            if (thread && Number.isFinite(at)) {
                thread.lastRunAt = Math.max(thread.lastRunAt ?? 0, at);
            }
        }

        return true;
    } catch (error) {
        log.debug({ error }, "t3code: the runs of the T3 Code threads were not readable, so a pin decides alone");
        return false;
    }
}

/**
 * The T3 Code thread of each asked session, by session id: the thread that holds it now (`t3ThreadHolding`), else the
 * T3 thread its newest pin names, because T3 Code's state may be missing, locked or too old to list the thread. A
 * session no T3 thread runs is absent. Pure: the caller reads the threads and the pins once for all sessions.
 */
export function t3ThreadsOfSessions({
    sessionIds,
    threads,
    pins,
}: {
    sessionIds: readonly string[];
    threads: ReadonlyMap<string, T3SessionThread>;
    pins: ReadonlyMap<string, { host?: PinHost; at?: number }>;
}): Map<string, string> {
    const holding = new Map<string, string>();

    for (const sessionId of sessionIds) {
        const pin = pins.get(sessionId);
        const thread = t3ThreadHolding({ thread: threads.get(sessionId), pin });
        const threadId = thread?.threadId ?? (pin?.host?.kind === "t3" ? pin.host.id : undefined);

        if (threadId) {
            holding.set(sessionId, threadId);
        }
    }

    return holding;
}

/**
 * The T3 Code thread that holds a session now, by T3 Code's record and the session's newest pin. The newer of the
 * two decides. A pin written after T3 Code's last run of the session wins: with no host the session was resumed in a
 * terminal and no longer runs in T3, and a pin that names another host or another thread wins too. A run that T3 Code
 * requested after the pin wins over it: a Codex session T3 Code resumes writes no pin, so an older terminal pin would
 * hide the thread for ever. With no pin, or with no known run time, the rule is as before: T3 Code's record decides
 * alone, and a pin wins over a record with no time.
 */
export function t3ThreadHolding({
    thread,
    pin,
}: {
    thread: T3SessionThread | undefined;
    pin: { host?: PinHost; at?: number } | undefined;
}): T3SessionThread | undefined {
    if (!thread) {
        return undefined;
    }

    if (!pin || (pin.at !== undefined && thread.lastRunAt !== undefined && thread.lastRunAt > pin.at)) {
        return thread;
    }

    if (!pin.host || pin.host.kind !== "t3" || (pin.host.id !== undefined && pin.host.id !== thread.threadId)) {
        return undefined;
    }

    return thread;
}
