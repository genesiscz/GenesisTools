import type { SQLQueryBindings } from "bun:sqlite";
import type { PacingState, PacingStore } from "@app/bazar/lib/pipeline/pacing";
import type { Sql } from "@app/bazar/lib/store/db";
import type { SourceStateRow } from "@app/bazar/lib/store/schema";

type Params = SQLQueryBindings[];

export function getSourceState(sql: Sql, source: string): SourceStateRow | null {
    return sql.query<SourceStateRow, Params>("SELECT * FROM source_state WHERE source = ?").get(source);
}

export function listSourceStates(sql: Sql): SourceStateRow[] {
    return sql.query<SourceStateRow, Params>("SELECT * FROM source_state ORDER BY source").all();
}

function ensureRow(sql: Sql, source: string): void {
    sql.query<never, Params>("INSERT OR IGNORE INTO source_state (source) VALUES (?)").run(source);
}

/**
 * Package A's PacingStore on the source_state table, shared by every process. A reader (doctor --live) gets a store
 * that answers and refuses to persist.
 */
export function createSourceStateStore(sql: Sql, options: { readonly?: boolean } = {}): PacingStore {
    return {
        async get(source): Promise<PacingState> {
            const row = getSourceState(sql, source);
            return { nextAllowedAt: row?.next_allowed_at ?? null, cooldownUntil: row?.cooldown_until ?? null };
        },
        async set(source, patch: Partial<PacingState>) {
            if (options.readonly) {
                return;
            }

            ensureRow(sql, source);

            if (patch.nextAllowedAt !== undefined) {
                sql.query<never, Params>("UPDATE source_state SET next_allowed_at = ? WHERE source = ?").run(
                    patch.nextAllowedAt,
                    source
                );
            }

            if (patch.cooldownUntil !== undefined) {
                sql.query<never, Params>("UPDATE source_state SET cooldown_until = ? WHERE source = ?").run(
                    patch.cooldownUntil,
                    source
                );
            }
        },
    };
}

/**
 * Health bookkeeping: the run a failing streak started in, and when the streak was announced. Writer only: call it
 * on a writer handle inside a run; a reader (doctor) reads the columns with getSourceState and never calls this.
 */
export function setSourceHealth(
    sql: Sql,
    input: { source: string; failingSinceRun: number | null; healthNotifiedAt: string | null }
): void {
    ensureRow(sql, input.source);
    sql.query<never, Params>(
        "UPDATE source_state SET failing_since_run = ?, health_notified_at = ? WHERE source = ?"
    ).run(input.failingSinceRun, input.healthNotifiedAt, input.source);
}
