import type { Dispatch } from "@app/bazar/lib/engine/types";
import type { NotifyPlan, PlannedNotification } from "@app/bazar/lib/notify/plan";
import { matchCzk } from "@app/bazar/lib/notify/plan";
import { renderDigest, renderNotification } from "@app/bazar/lib/notify/render";
import { immediate, type Sql } from "@app/bazar/lib/store/db";
import {
    attachToDigest,
    markRetryStarted,
    type Reservation,
    recordDispatch,
    reserveNotification,
    retryableNotifications,
} from "@app/bazar/lib/store/notifications";
import { logger } from "@genesiscz/utils/logger";

const log = logger.child({ component: "bazar:notify" });

export interface SendStats {
    reserved: number;
    sent: number;
    delivered: number;
    duplicates: number;
    retried: number;
}

function emptyStats(): SendStats {
    return { reserved: 0, sent: 0, delivered: 0, duplicates: 0, retried: 0 };
}

/**
 * Reserve, then send, then record. Only a row this call inserted is dispatched; a crash after the reserve leaves
 * sent_at NULL and the row is never sent again (a second message costs more trust than a late one). Bazar never
 * names a channel: which channels fire for app "bazar" is the user's notify config.
 */
export async function sendReserved(input: {
    sql: Sql;
    reservation: Reservation;
    dispatch: Dispatch;
    now: () => Date;
    stats: SendStats;
}): Promise<number | null> {
    const { sql, reservation: r, stats } = input;
    const id = reserveNotification(sql, r);

    if (id === null) {
        stats.duplicates++;
        return null;
    }

    stats.reserved++;
    await dispatchReserved({ ...input, id });
    return id;
}

/** Dispatches a reserved row and records the outcome on it (and on the digest items it carries). */
async function dispatchReserved(input: {
    sql: Sql;
    id: number;
    reservation: Reservation;
    dispatch: Dispatch;
    now: () => Date;
    stats: SendStats;
}): Promise<void> {
    const { sql, id, reservation: r, stats } = input;
    const report = await input.dispatch({
        app: "bazar",
        title: r.title,
        message: r.message,
        open: r.openUrl ?? undefined,
        id: r.dedupeKey,
        group: `bazar-${r.profile}`,
        timeSensitive: r.timeSensitive,
    });
    recordDispatch(sql, {
        id,
        sentAt: input.now().toISOString(),
        delivered: report.sent.length > 0,
        channels: report.sent,
    });
    stats.sent++;
    stats.delivered += report.sent.length > 0 ? 1 : 0;
    log.debug({ dedupeKey: r.dedupeKey, channels: report.sent }, "bazar notification dispatched");
}

function reservationOf(input: { profile: string; item: PlannedNotification; at: string }): Reservation {
    const c = input.item.candidate;
    const text = renderNotification(input.item);
    return {
        dedupeKey: input.item.dedupeKey,
        profile: input.profile,
        ruleId: input.item.ruleId,
        listingId: c.listingId,
        eventId: c.eventId,
        sellerKey: c.sellerKey,
        rootKey: c.rootKey,
        priceCzk: matchCzk(c),
        title: text.title,
        message: text.message,
        openUrl: c.url,
        timeSensitive: input.item.timeSensitive,
        reservedAt: input.at,
    };
}

export async function sendPlanned(input: {
    sql: Sql;
    plan: NotifyPlan;
    dispatch: Dispatch;
    now: () => Date;
    freshWithinHours: number;
}): Promise<SendStats> {
    const { sql, plan } = input;
    const stats = emptyStats();

    // Retries go first: a row dispatched in this call that reached no channel waits for the next run instead of
    // spending another attempt at once.
    await retryUndelivered({ ...input, stats });

    for (const item of plan.send) {
        await sendReserved({
            sql,
            reservation: reservationOf({ profile: plan.profile, item, at: input.now().toISOString() }),
            dispatch: input.dispatch,
            now: input.now,
            stats,
        });
    }

    if (plan.digest.length > 0) {
        const digest = reserveDigest({ sql, plan, at: input.now().toISOString(), stats });

        if (digest) {
            await dispatchReserved({
                sql,
                id: digest.id,
                reservation: digest.reservation,
                dispatch: input.dispatch,
                now: input.now,
                stats,
            });
        }
    }

    return stats;
}

/**
 * Reserves the digest items and their summary in one transaction and ties the items to the summary. The items then
 * take their delivery from the summary's dispatch and retries, so nothing reads as delivered before a channel took it.
 */
function reserveDigest(input: {
    sql: Sql;
    plan: NotifyPlan;
    at: string;
    stats: SendStats;
}): { id: number; reservation: Reservation } | null {
    const { sql, plan, at, stats } = input;

    return immediate(sql, () => {
        const fresh: PlannedNotification[] = [];
        const itemIds: number[] = [];

        for (const item of plan.digest) {
            const id = reserveNotification(sql, reservationOf({ profile: plan.profile, item, at }));

            if (id === null) {
                stats.duplicates++;
                continue;
            }

            itemIds.push(id);
            fresh.push(item);
        }

        if (fresh.length === 0) {
            return null;
        }

        const text = renderDigest(fresh);
        const first = fresh[0].candidate;
        const reservation: Reservation = {
            dedupeKey: `${plan.profile}/digest/run-${first.runId}/${first.eventId}`,
            profile: plan.profile,
            ruleId: "digest",
            listingId: null,
            eventId: null,
            sellerKey: null,
            rootKey: null,
            priceCzk: null,
            title: text.title,
            message: text.message,
            openUrl: null,
            // A time-sensitive item that overflowed into the digest keeps its urgency on the message that carries it.
            timeSensitive: fresh.some((item) => item.timeSensitive),
            reservedAt: at,
        };
        const id = reserveNotification(sql, reservation);

        // The key names the first fresh item's event, which this transaction just reserved, so it cannot exist yet.
        if (id === null) {
            throw new Error(`digest ${reservation.dedupeKey} is already reserved while its first item is new`);
        }

        attachToDigest(sql, { digestId: id, itemIds });
        stats.reserved++;
        return { id, reservation };
    });
}

/**
 * delivered = 0 (no channel took it): sent again, at most three attempts, only while the event is fresh. A digest
 * summary is retried for its items, which take its outcome.
 */
async function retryUndelivered(input: {
    sql: Sql;
    plan: NotifyPlan;
    dispatch: Dispatch;
    now: () => Date;
    freshWithinHours: number;
    stats: SendStats;
}): Promise<void> {
    const since = new Date(input.now().getTime() - input.freshWithinHours * 3_600_000).toISOString();

    for (const row of retryableNotifications(input.sql, { profile: input.plan.profile, since })) {
        markRetryStarted(input.sql, row.id);
        const report = await input.dispatch({
            app: "bazar",
            title: row.title,
            message: row.message,
            open: row.open_url ?? undefined,
            id: row.dedupe_key,
            group: `bazar-${row.profile}`,
            timeSensitive: row.time_sensitive === 1,
        });
        recordDispatch(input.sql, {
            id: row.id,
            sentAt: input.now().toISOString(),
            delivered: report.sent.length > 0,
            channels: report.sent,
        });
        input.stats.retried++;
        input.stats.delivered += report.sent.length > 0 ? 1 : 0;
    }
}
