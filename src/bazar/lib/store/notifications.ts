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

export function recordDispatch(
    sql: Sql,
    input: { id: number; sentAt: string; delivered: boolean; channels: readonly string[] }
): void {
    sql.query<never, Params>(
        "UPDATE notifications SET sent_at = ?, delivered = ?, channels_json = ?, attempts = attempts + 1 WHERE id = ?"
    ).run(input.sentAt, input.delivered ? 1 : 0, toJson(input.channels), input.id);
}

/** Marks a row as being sent again; a crash after this leaves sent_at as it was and the row is not retried twice. */
export function markRetryStarted(sql: Sql, id: number): void {
    sql.query<never, Params>("UPDATE notifications SET delivered = NULL WHERE id = ?").run(id);
}

export function notificationsSince(sql: Sql, input: { profile: string; since: string }): NotificationRow[] {
    return sql
        .query<NotificationRow, Params>(
            "SELECT * FROM notifications WHERE profile = ? AND reserved_at >= ? ORDER BY id"
        )
        .all(input.profile, input.since);
}

/** Rows whose dispatch reached no channel: retried at most three times, only while fresh. */
export function retryableNotifications(sql: Sql, input: { profile: string; since: string }): NotificationRow[] {
    return sql
        .query<NotificationRow, Params>(
            `SELECT * FROM notifications WHERE profile = ? AND delivered = 0 AND attempts < 3 AND reserved_at >= ?
             ORDER BY id`
        )
        .all(input.profile, input.since);
}

/** Reserved and never recorded: a crash between reserve and dispatch. doctor lists them; they are never resent. */
export function unknownOutcomeNotifications(sql: Sql): NotificationRow[] {
    return sql
        .query<NotificationRow, Params>("SELECT * FROM notifications WHERE sent_at IS NULL ORDER BY id DESC LIMIT 50")
        .all();
}

/** The lowest price already announced for a root listing under one rule (price-drop baseline). */
export function lowestAnnouncedCzk(sql: Sql, input: { profile: string; rootKey: string }): number | null {
    const row = sql
        .query<{ czk: number | null }, Params>(
            "SELECT MIN(price_czk) AS czk FROM notifications WHERE profile = ? AND root_key = ? AND price_czk IS NOT NULL"
        )
        .get(input.profile, input.rootKey);
    return row?.czk ?? null;
}
