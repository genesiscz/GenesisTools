import type { SQLQueryBindings } from "bun:sqlite";
import type { Sql } from "@app/bazar/lib/store/db";
import { toJson } from "@app/bazar/lib/store/json";
import type { NotificationRow } from "@app/bazar/lib/store/schema";

type Params = SQLQueryBindings[];

export interface Reservation {
    dedupeKey: string;
    profile: string;
    ruleId: string;
    listingId: number | null;
    eventId: number | null;
    sellerKey: string | null;
    rootKey: string | null;
    priceCzk: number | null;
    title: string;
    message: string;
    openUrl: string | null;
    timeSensitive: boolean;
    reservedAt: string;
}

/** Step 1 of reserve-before-send. Only a new row (changes = 1) may go on to dispatch. */
export function reserveNotification(sql: Sql, r: Reservation): number | null {
    const result = sql
        .query<never, Params>(
            `INSERT INTO notifications (dedupe_key, profile, rule_id, listing_id, event_id, seller_key, root_key, price_czk,
                title, message, open_url, time_sensitive, reserved_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (dedupe_key) DO NOTHING`
        )
        .run(
            r.dedupeKey,
            r.profile,
            r.ruleId,
            r.listingId,
            r.eventId,
            r.sellerKey,
            r.rootKey,
            r.priceCzk,
            r.title,
            r.message,
            r.openUrl,
            r.timeSensitive ? 1 : 0,
            r.reservedAt
        );
    return result.changes === 1 ? Number(result.lastInsertRowid) : null;
}

/** Ties digest items to the digest summary that carries them; they then share its delivery record. */
export function attachToDigest(sql: Sql, input: { digestId: number; itemIds: readonly number[] }): void {
    const attach = sql.query<never, Params>("UPDATE notifications SET digest_id = ? WHERE id = ?");

    for (const id of input.itemIds) {
        attach.run(input.digestId, id);
    }
}

/** Records the outcome of one dispatch on the row and on the digest items it carried. */
export function recordDispatch(
    sql: Sql,
    input: { id: number; sentAt: string; delivered: boolean; channels: readonly string[] }
): void {
    sql.query<never, Params>(
        `UPDATE notifications SET sent_at = ?, delivered = ?, channels_json = ?, attempts = attempts + 1
         WHERE id = ? OR digest_id = ?`
    ).run(input.sentAt, input.delivered ? 1 : 0, toJson(input.channels), input.id, input.id);
}

/**
 * Marks a row (and its digest items) as being sent again. A crash after this leaves delivered NULL with sent_at
 * set: the row is not retried twice, and unknownOutcomeNotifications lists it.
 */
export function markRetryStarted(sql: Sql, id: number): void {
    sql.query<never, Params>("UPDATE notifications SET delivered = NULL WHERE id = ? OR digest_id = ?").run(id, id);
}

export function notificationsSince(sql: Sql, input: { profile: string; since: string }): NotificationRow[] {
    return sql
        .query<NotificationRow, Params>(
            "SELECT * FROM notifications WHERE profile = ? AND reserved_at >= ? ORDER BY id"
        )
        .all(input.profile, input.since);
}

/**
 * Rows whose dispatch reached no channel: at most three attempts in all (the first one included), only while fresh. Freshness is the time of
 * the event the row announces (the planner's rule); a row without an event (a digest summary) uses its reservation
 * time. Digest items are retried through their summary, never one by one.
 */
export function retryableNotifications(sql: Sql, input: { profile: string; since: string }): NotificationRow[] {
    return sql
        .query<NotificationRow, Params>(
            `SELECT n.* FROM notifications n LEFT JOIN events e ON e.id = n.event_id
             WHERE n.profile = ? AND n.delivered = 0 AND n.attempts < 3 AND n.digest_id IS NULL
               AND COALESCE(e.at, n.reserved_at) >= ?
             ORDER BY n.id`
        )
        .all(input.profile, input.since);
}

/**
 * Dispatches with no recorded outcome: a crash between reserve and dispatch (sent_at NULL), or during a retry
 * (delivered NULL after markRetryStarted). doctor lists them; they are never resent. Digest items follow their summary.
 */
export function unknownOutcomeNotifications(sql: Sql): NotificationRow[] {
    return sql
        .query<NotificationRow, Params>(
            `SELECT * FROM notifications WHERE (sent_at IS NULL OR delivered IS NULL) AND digest_id IS NULL
             ORDER BY id DESC LIMIT 50`
        )
        .all();
}

/**
 * The lowest price a channel took for each root listing (price-drop baseline). A reservation that reached no
 * channel, or whose outcome is unknown, was never seen by the user and does not lower the baseline.
 */
export function lowestAnnouncedCzkByRoot(
    sql: Sql,
    input: { profile: string; rootKeys: readonly string[] }
): Map<string, number> {
    const out = new Map<string, number>();
    const keys = [...new Set(input.rootKeys)];

    for (let i = 0; i < keys.length; i += 500) {
        const chunk = keys.slice(i, i + 500);
        const marks = chunk.map(() => "?").join(", ");
        const rows = sql
            .query<{ root_key: string; czk: number }, Params>(
                `SELECT root_key, MIN(price_czk) AS czk FROM notifications
                 WHERE profile = ? AND delivered = 1 AND price_czk IS NOT NULL AND root_key IN (${marks})
                 GROUP BY root_key`
            )
            .all(input.profile, ...chunk);

        for (const row of rows) {
            out.set(row.root_key, row.czk);
        }
    }

    return out;
}
