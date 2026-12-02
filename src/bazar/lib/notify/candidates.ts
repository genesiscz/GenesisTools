import type { SQLQueryBindings } from "bun:sqlite";
import { repostRoot } from "@app/bazar/lib/engine/reposts";
import type { NotifyCandidate } from "@app/bazar/lib/notify/plan";
import { effectiveClassesOf } from "@app/bazar/lib/store/classifications";
import type { Sql } from "@app/bazar/lib/store/db";
import { fromJson, stringArray } from "@app/bazar/lib/store/json";
import { getListingsByIds, listingKey, rowPrice } from "@app/bazar/lib/store/listings";
import { lowestAnnouncedCzkByRoot } from "@app/bazar/lib/store/notifications";
import type { EventRow, ListingRow } from "@app/bazar/lib/store/schema";
import { EVENT_KINDS, type EventKind, type Price } from "@app/bazar/lib/types";

function asPrice(value: unknown): Price | null {
    if (value === null || typeof value !== "object" || !("kind" in value)) {
        return null;
    }

    if (value.kind === "exact" && "czk" in value && typeof value.czk === "number") {
        return { kind: "exact", czk: value.czk };
    }

    if (value.kind === "agreement" || value.kind === "in_text" || value.kind === "offer" || value.kind === "free") {
        return { kind: value.kind };
    }

    return { kind: "unknown" };
}

function asKind(kind: string): EventKind | null {
    return EVENT_KINDS.find((k) => k === kind) ?? null;
}

/**
 * Joins events with their listing, effective class and announced-price baseline. Each listing's repost root is walked
 * once, and the baselines of every price change are read in one batch.
 */
export function notifyCandidates(
    sql: Sql,
    input: { profile: string; events: readonly EventRow[]; sourceLabels: Readonly<Record<string, string>> }
): NotifyCandidate[] {
    const listings = new Map(
        getListingsByIds(
            sql,
            input.events.map((e) => e.listing_id)
        ).map((l) => [l.id, l])
    );
    const classes = effectiveClassesOf(sql, [...listings.keys()], input.profile);
    const roots = new Map<number, string>();
    const rootOf = (listing: ListingRow): string => {
        const known = roots.get(listing.id);

        if (known !== undefined) {
            return known;
        }

        const root = repostRoot(sql, listing);
        roots.set(listing.id, root);
        return root;
    };
    const joined = input.events.flatMap((event) => {
        const listing = listings.get(event.listing_id);
        const kind = asKind(event.kind);
        return listing && kind ? [{ event, listing, kind, rootKey: rootOf(listing) }] : [];
    });
    const baselines = lowestAnnouncedCzkByRoot(sql, {
        profile: input.profile,
        rootKeys: joined.filter((j) => j.kind === "price_changed").map((j) => j.rootKey),
    });
    const out: NotifyCandidate[] = [];

    for (const { event, listing, kind, rootKey } of joined) {
        const lc = classes.get(listing.id);
        const flags = [...stringArray(lc?.flags_json ?? null), ...stringArray(lc?.verdict_flags_json ?? null)];
        const eventNew = fromJson(event.new_json);
        const eventPrice = kind === "price_changed" ? asPrice(eventNew) : null;
        out.push({
            eventId: event.id,
            runId: event.run_id,
            kind,
            at: event.at,
            listingId: listing.id,
            key: listingKey(listing),
            rootKey,
            sellerKey: listing.seller_key,
            class: event.class_at_event ?? lc?.class ?? null,
            confidence: lc?.confidence ?? null,
            flags,
            price: eventPrice ?? rowPrice(listing),
            oldPrice: kind === "price_changed" ? asPrice(fromJson(event.old_json)) : null,
            title: listing.title,
            url: listing.url,
            locality: listing.locality,
            sourceLabel: input.sourceLabels[listing.source] ?? listing.source,
            lowestAnnouncedCzk: kind === "price_changed" ? (baselines.get(rootKey) ?? null) : null,
        });
    }

    return out;
}

/**
 * sentToday: messages reserved in the last 24 hours, a digest counted once (its summary row, not its items).
 * history: the reservations the planner can use, digest summaries left out: the recent ones (the cooldown window, at
 * least the last hour, for the listing and seller throttles) and the older ones whose dedupe key is one of `keys`
 * (`candidateKeys` of this run's events). A dedupe key never expires, but only a key the planner asks about is read,
 * so the cost follows the run, not the whole alert history.
 */
export function notifyHistory(
    sql: Sql,
    input: { profile: string; now: Date; keys: readonly string[]; recentMinutes?: number }
) {
    const since = new Date(input.now.getTime() - 86_400_000).toISOString();
    const today = sql
        .query<{ n: number }, SQLQueryBindings[]>(
            "SELECT COUNT(*) AS n FROM notifications WHERE profile = ? AND reserved_at >= ? AND digest_id IS NULL"
        )
        .get(input.profile, since);
    type Row = {
        dedupe_key: string;
        rule_id: string;
        root_key: string | null;
        seller_key: string | null;
        reserved_at: string;
    };
    const columns = "SELECT dedupe_key, rule_id, root_key, seller_key, reserved_at FROM notifications";
    const recentFrom = new Date(input.now.getTime() - Math.max(input.recentMinutes ?? 0, 60) * 60_000).toISOString();
    const byKey = new Map<string, Row>();
    const recent = sql
        .query<Row, SQLQueryBindings[]>(`${columns} WHERE profile = ? AND rule_id != 'digest' AND reserved_at >= ?`)
        .all(input.profile, recentFrom);

    for (const row of recent) {
        byKey.set(row.dedupe_key, row);
    }

    const keys = [...new Set(input.keys)];

    // One placeholder per key: chunked, so a large run stays below SQLite's bind-variable limit.
    for (let i = 0; i < keys.length; i += 500) {
        const chunk = keys.slice(i, i + 500);
        const marks = chunk.map(() => "?").join(", ");
        const known = sql
            .query<Row, SQLQueryBindings[]>(
                `${columns} WHERE profile = ? AND rule_id != 'digest' AND dedupe_key IN (${marks})`
            )
            .all(input.profile, ...chunk);

        for (const row of known) {
            byKey.set(row.dedupe_key, row);
        }
    }

    const rows = [...byKey.values()];
    return {
        sentToday: today?.n ?? 0,
        history: rows.map((r) => ({
            dedupeKey: r.dedupe_key,
            ruleId: r.rule_id,
            rootKey: r.root_key,
            sellerKey: r.seller_key,
            reservedAt: r.reserved_at,
        })),
    };
}
