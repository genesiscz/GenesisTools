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
 * history: every earlier reservation except digest summaries. Its dedupe keys never expire (the table's key does not),
 * and the planner reads only the recent rows for the listing and seller throttles.
 */
export function notifyHistory(sql: Sql, input: { profile: string; now: Date }) {
    const since = new Date(input.now.getTime() - 86_400_000).toISOString();
    const today = sql
        .query<{ n: number }, SQLQueryBindings[]>(
            "SELECT COUNT(*) AS n FROM notifications WHERE profile = ? AND reserved_at >= ? AND digest_id IS NULL"
        )
        .get(input.profile, since);
    const rows = sql
        .query<
            {
                dedupe_key: string;
                rule_id: string;
                root_key: string | null;
                seller_key: string | null;
                reserved_at: string;
            },
            SQLQueryBindings[]
        >(
            `SELECT dedupe_key, rule_id, root_key, seller_key, reserved_at FROM notifications
             WHERE profile = ? AND rule_id != 'digest'`
        )
        .all(input.profile);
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
