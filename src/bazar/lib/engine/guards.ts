import type { SQLQueryBindings } from "bun:sqlite";
import type { SourceRead } from "@app/bazar/lib/pipeline/read";
import type { Sql } from "@app/bazar/lib/store/db";
import { logger } from "@genesiscz/utils/logger";

const log = logger.child({ component: "bazar:guards" });
/** Stored as the error of a read the guard downgraded, so a source's own partial read is never counted as one. */
export const ROW_SHARE_GUARD = "row_share_guard";
const HISTORY = 5;
/** Guard downgrades in a row after which a lower count is the query's new normal. */
const SUSTAINED = 3;
/**
 * Guard downgrades with no rows in a row after which an empty answer is the query's new normal. Longer than SUSTAINED
 * because an empty read marks every listing of the query missing; a bazaar ad still needs a probe to be removed.
 */
const EMPTY_SUSTAINED = HISTORY;

export interface GuardedRead {
    read: SourceRead;
    /** ROW_SHARE_GUARD when the guard downgraded this read, else null. */
    guard: string | null;
}

/** The middle value; the mean of the two middle values for an even count. */
function median(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The run of the newest complete read that followed SUSTAINED guard downgrades in a row: the baseline restarts there.
 * Only a restart at or after the oldest of the HISTORY newest complete reads can change their median, so the scan
 * starts there, however many partial reads lie between them, and reads SUSTAINED rows before it for the streak.
 */
function baselineStartRun(sql: Sql, queryId: number): number {
    type Row = { run_id: number; complete: number; error: string | null };
    const complete = sql
        .query<{ run_id: number }, SQLQueryBindings[]>(
            "SELECT run_id FROM reads WHERE query_id = ? AND complete = 1 ORDER BY run_id DESC LIMIT ?"
        )
        .all(queryId, HISTORY);
    const oldest = complete.at(-1)?.run_id;

    if (oldest === undefined) {
        return 0;
    }

    const window = sql
        .query<Row, SQLQueryBindings[]>(
            "SELECT run_id, complete, error FROM reads WHERE query_id = ? AND run_id >= ? ORDER BY run_id DESC"
        )
        .all(queryId, oldest);
    const reads = [
        ...window,
        ...sql
            .query<Row, SQLQueryBindings[]>(
                "SELECT run_id, complete, error FROM reads WHERE query_id = ? AND run_id < ? ORDER BY run_id DESC LIMIT ?"
            )
            .all(queryId, oldest, SUSTAINED),
    ];

    for (let i = 0; i < window.length; i++) {
        const streak = reads.slice(i + 1, i + 1 + SUSTAINED);

        if (
            reads[i].complete === 1 &&
            streak.length === SUSTAINED &&
            streak.every((r) => r.error === ROW_SHARE_GUARD)
        ) {
            return reads[i].run_id;
        }
    }

    return 0;
}

/**
 * A "complete" read with fewer rows than minRowsShare x the median of the last five complete reads of the same query
 * is downgraded to partial before apply, so a half-empty answer (a silent cap, a broken page) cannot mark listings
 * missing. A query with no complete history passes unchanged. The baseline adapts, counting only reads this guard
 * downgraded (a source's own partial read never counts): after three such reads in a row with rows, a read that is not
 * far below their median passes; after five such reads in a row with no rows, an empty read passes. So a lasting
 * drop, to fewer results or to none, does not stop removal detection for the query.
 */
export function guardRowShare(
    sql: Sql,
    input: { queryId: number; read: SourceRead; minRowsShare: number }
): GuardedRead {
    const { read } = input;

    if (!read.complete || input.minRowsShare <= 0) {
        return { read, guard: null };
    }

    const rows = sql
        .query<{ rows_seen: number }, SQLQueryBindings[]>(
            "SELECT rows_seen FROM reads WHERE query_id = ? AND complete = 1 AND run_id >= ? ORDER BY run_id DESC LIMIT ?"
        )
        .all(input.queryId, baselineStartRun(sql, input.queryId), HISTORY)
        .map((r) => r.rows_seen);

    if (rows.length === 0) {
        return { read, guard: null };
    }

    const typical = median(rows);
    const cutoff = input.minRowsShare * typical;

    if (read.listings.length >= cutoff) {
        return { read, guard: null };
    }

    const empty = read.listings.length === 0;
    const needed = empty ? EMPTY_SUSTAINED : SUSTAINED;
    const recent = sql
        .query<{ rows_seen: number; error: string | null }, SQLQueryBindings[]>(
            "SELECT rows_seen, error FROM reads WHERE query_id = ? ORDER BY run_id DESC LIMIT ?"
        )
        .all(input.queryId, needed);
    const sustained =
        recent.length === needed &&
        recent.every((r) => r.error === ROW_SHARE_GUARD && (empty ? r.rows_seen === 0 : r.rows_seen > 0));

    if (sustained && read.listings.length >= input.minRowsShare * median(recent.map((r) => r.rows_seen))) {
        log.info(
            {
                source: read.source,
                queryKey: read.queryKey,
                rows: read.listings.length,
                median: typical,
                reads: needed,
            },
            "the drop in rows lasted through the guard's downgrades; this read is the query's new baseline"
        );
        return { read, guard: null };
    }

    log.warn(
        {
            source: read.source,
            queryKey: read.queryKey,
            rows: read.listings.length,
            median: typical,
            minRowsShare: input.minRowsShare,
        },
        "a complete read returned too few rows; it counts as partial"
    );
    return { read: { ...read, status: "partial", complete: false }, guard: ROW_SHARE_GUARD };
}
