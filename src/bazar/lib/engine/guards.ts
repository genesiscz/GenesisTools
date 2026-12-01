import type { SQLQueryBindings } from "bun:sqlite";
import type { SourceRead } from "@app/bazar/lib/pipeline/read";
import type { Sql } from "@app/bazar/lib/store/db";
import { logger } from "@genesiscz/utils/logger";

const log = logger.child({ component: "bazar:guards" });
const HISTORY = 5;

/**
 * A "complete" read with fewer rows than minRowsShare x the median of the last five complete reads of the same query
 * is downgraded to partial before apply, so a half-empty answer (a silent cap, a broken page) cannot mark listings
 * missing. A query with no complete history passes unchanged.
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
        .map((r) => r.rows_seen)
        .sort((a, b) => a - b);

    if (rows.length === 0) {
        return read;
    }

    const median = rows[Math.floor(rows.length / 2)];

    if (read.listings.length >= input.minRowsShare * median) {
        return read;
    }

    log.warn(
        {
            source: read.source,
            queryKey: read.queryKey,
            rows: read.listings.length,
            median,
            minRowsShare: input.minRowsShare,
        },
        "a complete read returned too few rows; it counts as partial"
    );
    return { ...read, status: "partial", complete: false };
}
