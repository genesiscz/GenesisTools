import type { SQLQueryBindings } from "bun:sqlite";
import type { Sql } from "@app/bazar/lib/store/db";
import type { QueryRow, ReadRow, RunRow, RunTrigger } from "@app/bazar/lib/store/schema";
import { SafeJSON } from "@genesiscz/utils/json";

type Params = SQLQueryBindings[];

export function insertRun(
    sql: Sql,
    input: { startedAt: string; trigger: RunTrigger; toolVersion: string; profile: string }
): number {
    const result = sql
        .query<never, Params>("INSERT INTO runs (started_at, trigger, tool_version, profile) VALUES (?, ?, ?, ?)")
        .run(input.startedAt, input.trigger, input.toolVersion, input.profile);
    return Number(result.lastInsertRowid);
}

export function setRunSnapshot(sql: Sql, runId: number, snapshotPath: string): void {
    sql.query<never, Params>("UPDATE runs SET snapshot_path = ? WHERE id = ?").run(snapshotPath, runId);
}

export function finishRun(sql: Sql, runId: number, finishedAt: string): void {
    sql.query<never, Params>("UPDATE runs SET finished_at = ? WHERE id = ?").run(finishedAt, runId);
}

export function getRun(sql: Sql, runId: number): RunRow | null {
    return sql.query<RunRow, Params>("SELECT * FROM runs WHERE id = ?").get(runId);
}

export function latestFinishedRun(sql: Sql): RunRow | null {
    return sql.query<RunRow, Params>("SELECT * FROM runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1").get();
}

/**
 * The newest finished run of `profile` when every one of `sources` was read by a finished run of that profile since
 * `since` (any status: a failed or a cooldown read was tried too); with `depth: "full"` only full reads count. Null
 * when a source was not read: a `--source` run never stands in for a run over all of them.
 */
export function freshCoverage(
    sql: Sql,
    input: { profile: string; sources: readonly string[]; since: string; depth?: "head" | "full" }
): RunRow | null {
    const full = input.depth === "full";
    const rows = sql
        .query<{ source: string; run_id: number }, Params>(
            `SELECT r.source, MAX(r.run_id) AS run_id FROM reads r JOIN runs u ON u.id = r.run_id
             WHERE u.finished_at IS NOT NULL AND u.finished_at >= ? AND u.profile = ?${full ? " AND r.depth = 'full'" : ""}
             GROUP BY r.source`
        )
        .all(input.since, input.profile);
    const read = new Map(rows.map((row) => [row.source, row.run_id]));

    if (input.sources.length === 0 || !input.sources.every((source) => read.has(source))) {
        return null;
    }

    return sql
        .query<RunRow, Params>(
            "SELECT * FROM runs WHERE finished_at IS NOT NULL AND profile = ? ORDER BY id DESC LIMIT 1"
        )
        .get(input.profile);
}

/** The run a verdict-time event belongs to: the newest finished run, else the newest run of any kind. */
export function runForOutOfRunEvent(sql: Sql): number | null {
    const finished = latestFinishedRun(sql);

    if (finished) {
        return finished.id;
    }

    const any = sql.query<{ id: number }, Params>("SELECT id FROM runs ORDER BY id DESC LIMIT 1").get();
    return any?.id ?? null;
}

export function listRuns(sql: Sql, limit: number): RunRow[] {
    return sql.query<RunRow, Params>("SELECT * FROM runs ORDER BY id DESC LIMIT ?").all(limit);
}

export function upsertQuery(sql: Sql, input: { source: string; queryKey: string; query: unknown }): QueryRow {
    sql.query<never, Params>(
        "INSERT INTO queries (source, query_key, query_json) VALUES (?, ?, ?) ON CONFLICT (source, query_key) DO NOTHING"
    ).run(input.source, input.queryKey, SafeJSON.stringify(input.query, { strict: true }));
    const row = sql
        .query<QueryRow, Params>("SELECT * FROM queries WHERE source = ? AND query_key = ?")
        .get(input.source, input.queryKey);

    if (!row) {
        throw new Error(`query row missing after upsert: ${input.source} ${input.queryKey}`);
    }

    return row;
}

export function getQuery(sql: Sql, source: string, queryKey: string): QueryRow | null {
    return sql
        .query<QueryRow, Params>("SELECT * FROM queries WHERE source = ? AND query_key = ?")
        .get(source, queryKey);
}

export function markQuerySeeded(sql: Sql, queryId: number, runId: number): void {
    sql.query<never, Params>("UPDATE queries SET seeded_run_id = ? WHERE id = ? AND seeded_run_id IS NULL").run(
        runId,
        queryId
    );
}

export function insertRead(sql: Sql, row: ReadRow): void {
    sql.query<never, Params>(
        `INSERT OR REPLACE INTO reads (run_id, query_id, source, route, depth, status, complete, total_reported,
            rows_seen, requests, skipped_json, error, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
        row.run_id,
        row.query_id,
        row.source,
        row.route,
        row.depth,
        row.status,
        row.complete,
        row.total_reported,
        row.rows_seen,
        row.requests,
        row.skipped_json,
        row.error,
        row.started_at,
        row.finished_at
    );
}

export function lastReadOf(sql: Sql, queryId: number): ReadRow | null {
    return sql
        .query<ReadRow, Params>("SELECT * FROM reads WHERE query_id = ? ORDER BY run_id DESC LIMIT 1")
        .get(queryId);
}

export function lastCompleteReadOf(sql: Sql, queryId: number): ReadRow | null {
    return sql
        .query<ReadRow, Params>("SELECT * FROM reads WHERE query_id = ? AND complete = 1 ORDER BY run_id DESC LIMIT 1")
        .get(queryId);
}

export function readsOfRun(sql: Sql, runId: number): ReadRow[] {
    return sql.query<ReadRow, Params>("SELECT * FROM reads WHERE run_id = ? ORDER BY source, query_id").all(runId);
}

/** Reads of a set of runs, bounded in SQL by the run list. */
export function readsOfRuns(sql: Sql, runIds: readonly number[]): ReadRow[] {
    const rows: ReadRow[] = [];

    // One placeholder per id: chunked, so a long history stays below SQLite's bind-variable limit.
    for (let i = 0; i < runIds.length; i += 500) {
        const chunk = runIds.slice(i, i + 500);
        const marks = chunk.map(() => "?").join(", ");
        rows.push(...sql.query<ReadRow, Params>(`SELECT * FROM reads WHERE run_id IN (${marks})`).all(...chunk));
    }

    return rows.sort((a, b) => a.run_id - b.run_id || a.query_id - b.query_id);
}

export function lastCompleteRunOfSource(sql: Sql, source: string): number | null {
    const row = sql
        .query<{ run_id: number | null }, Params>(
            "SELECT MAX(run_id) AS run_id FROM reads WHERE source = ? AND complete = 1"
        )
        .get(source);
    return row?.run_id ?? null;
}

export function eventCountsOfRun(sql: Sql, runId: number): Record<string, number> {
    const rows = sql
        .query<{ kind: string; n: number }, Params>(
            "SELECT kind, COUNT(*) AS n FROM events WHERE run_id = ? GROUP BY kind"
        )
        .all(runId);
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]));
}
