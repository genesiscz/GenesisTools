import type { Dispatch } from "@app/bazar/lib/engine/types";
import type { NotifyPlan, PlannedNotification } from "@app/bazar/lib/notify/plan";
import { renderDigest, renderNotification } from "@app/bazar/lib/notify/render";
import type { Sql } from "@app/bazar/lib/store/db";
import { priceCzk } from "@app/bazar/lib/store/listings";
import {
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
    return id;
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
        priceCzk: priceCzk(c.price),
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
        const fresh: PlannedNotification[] = [];

        for (const item of plan.digest) {
            const row = reservationOf({ profile: plan.profile, item, at: input.now().toISOString() });
            const id = reserveNotification(sql, row);

            if (id === null) {
                stats.duplicates++;
                continue;
            }

            recordDispatch(sql, { id, sentAt: input.now().toISOString(), delivered: true, channels: ["digest"] });
            fresh.push(item);
        }

        if (fresh.length > 0) {
            const text = renderDigest(fresh);
            const first = fresh[0].candidate;
            await sendReserved({
                sql,
                reservation: {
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
                    timeSensitive: false,
                    reservedAt: input.now().toISOString(),
                },
                dispatch: input.dispatch,
                now: input.now,
                stats,
            });
        }
    }

    await retryUndelivered({ ...input, stats });
    return stats;
}

/** delivered = 0 (no channel took it): sent again, at most three attempts, only while fresh. */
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
