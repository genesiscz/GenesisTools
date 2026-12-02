import type { SQLQueryBindings } from "bun:sqlite";
import type { SourceRead } from "@app/bazar/lib/pipeline/read";
import type { Sql } from "@app/bazar/lib/store/db";
import { logger } from "@genesiscz/utils/logger";

const log = logger.child({ component: "bazar:guards" });
const HISTORY = 5;
/** Downgraded reads in a row after which a lower count is the query's new normal. */
const SUSTAINED = 3;

/** The middle value; the mean of the two middle values for an even count. */
function median(values: readonly number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * A "complete" read with fewer rows than minRowsShare x the median of the last five complete reads of the same query
 * is downgraded to partial before apply, so a half-empty answer (a silent cap, a broken page) cannot mark listings
 * missing. A query with no complete history passes unchanged. The baseline adapts: after three full reads in a row
 * that were stored as partial with rows, a read that is not far below their median passes, so a lasting drop in
 * results does not stop removal detection for the query.
 */
export function guardRowShare(
    sql: Sql,
    input: { queryId: number; read: SourceRead; minRowsShare: number }
): SourceRead {
    const { read } = input;

    if (!read.complete || input.minRowsShare <= 0) {
        return read;
    }

    const rows = sql
        .query<{ rows_seen: number }, SQLQueryBindings[]>(
            "SELECT rows_seen FROM reads WHERE query_id = ? AND complete = 1 ORDER BY run_id DESC LIMIT ?"
        )
        .all(input.queryId, HISTORY)
        .map((r) => r.rows_seen);

    if (rows.length === 0) {
        return read;
    }

    const typical = median(rows);
    const cutoff = input.minRowsShare * typical;

    if (read.listings.length >= cutoff) {
        return read;
    }

    const recent = sql
        .query<{ rows_seen: number; status: string; depth: string; complete: number }, SQLQueryBindings[]>(
            "SELECT rows_seen, status, depth, complete FROM reads WHERE query_id = ? ORDER BY run_id DESC LIMIT ?"
        )
        .all(input.queryId, SUSTAINED);
    const sustainedDrop =
        recent.length === SUSTAINED &&
        recent.every(
            (r) =>
                r.complete === 0 &&
                r.status === "partial" &&
                r.depth === "full" &&
                r.rows_seen > 0 &&
                r.rows_seen < cutoff
        );

    if (sustainedDrop && read.listings.length >= input.minRowsShare * median(recent.map((r) => r.rows_seen))) {
        log.info(
            { source: read.source, queryKey: read.queryKey, rows: read.listings.length, median: typical },
            "the drop in rows lasted three reads; this read is the query's new baseline"
        );
        return read;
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
    return { ...read, status: "partial", complete: false };
}
