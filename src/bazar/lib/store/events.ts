import type { SQLQueryBindings } from "bun:sqlite";
import type { Sql } from "@app/bazar/lib/store/db";
import { toJson } from "@app/bazar/lib/store/json";
import type { EventRow } from "@app/bazar/lib/store/schema";
import type { EventKind } from "@app/bazar/lib/types";

type Params = SQLQueryBindings[];

export interface NewEvent {
    runId: number;
    at: string;
    listingId: number;
    kind: EventKind;
    /** Only reclassified carries a profile. */
    profile?: string;
    old?: unknown;
    new?: unknown;
    classAtEvent?: string | null;
    dedupe?: string;
}

/**
 * INSERT OR IGNORE on (run, listing, kind, profile, dedupe): a replayed run writes nothing twice. Null when ignored.
 * A reclassified event without its own dedupe is keyed by the class it moved to, so a later pass of the same run
 * that moves the listing on records that step too.
 */
export function insertEvent(sql: Sql, event: NewEvent): number | null {
    const result = sql
        .query<never, Params>(
            `INSERT OR IGNORE INTO events (run_id, at, listing_id, kind, profile, old_json, new_json, class_at_event, dedupe)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
            event.runId,
            event.at,
            event.listingId,
            event.kind,
            event.profile ?? "",
            event.old === undefined ? null : toJson(event.old),
            event.new === undefined ? null : toJson(event.new),
            event.classAtEvent ?? null,
            event.dedupe ?? (event.kind === "reclassified" ? `to:${event.classAtEvent ?? ""}` : "")
        );
    return result.changes === 1 ? Number(result.lastInsertRowid) : null;
}

/** G1: stamps the effective class of the run's profile on the run's events that do not carry one yet. */
export function fillClassAtEvent(sql: Sql, runId: number, profile: string): number {
    const result = sql
        .query<never, Params>(
            `UPDATE events SET class_at_event = (
                SELECT lc.class FROM listing_class lc WHERE lc.listing_id = events.listing_id AND lc.profile = ?)
             WHERE run_id = ? AND class_at_event IS NULL`
        )
        .run(profile, runId);
    return result.changes;
}

export function eventsOfListing(sql: Sql, listingId: number, limit: number): EventRow[] {
    return sql
        .query<EventRow, Params>("SELECT * FROM events WHERE listing_id = ? ORDER BY id DESC LIMIT ?")
        .all(listingId, limit);
}

export function eventsOfRun(sql: Sql, runId: number): EventRow[] {
    return sql.query<EventRow, Params>("SELECT * FROM events WHERE run_id = ? ORDER BY id").all(runId);
}

export function maxEventIdOfRunsUpTo(sql: Sql, runId: number): number {
    const row = sql
        .query<{ id: number | null }, Params>(
            "SELECT MAX(e.id) AS id FROM events e JOIN runs r ON r.id = e.run_id WHERE r.finished_at IS NOT NULL AND e.run_id <= ?"
        )
        .get(runId);
    return row?.id ?? 0;
}

export function getEvent(sql: Sql, id: number): EventRow | null {
    return sql.query<EventRow, Params>("SELECT * FROM events WHERE id = ?").get(id);
}
