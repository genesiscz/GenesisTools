import type { SQLQueryBindings } from "bun:sqlite";
import type { Sql } from "@app/bazar/lib/store/db";
import { insertEvent } from "@app/bazar/lib/store/events";
import { foldText, listingKey, setRepostOf } from "@app/bazar/lib/store/listings";
import type { ListingRow } from "@app/bazar/lib/store/schema";

const MIN_FOLDED_TITLE = 12;

/**
 * A new id with the same seller key and the same folded title of 12 or more characters, where the older listing was
 * gone before the newer one appeared, is a repost. The rows stay separate: repost_of links them and a repost_linked
 * event is written. Price is not a condition.
 */
export function linkReposts(sql: Sql, input: { runId: number; at: string; listingIds: readonly number[] }): number {
    let linked = 0;

    for (const id of input.listingIds) {
        const listing = sql.query<ListingRow, SQLQueryBindings[]>("SELECT * FROM listings WHERE id = ?").get(id);

        if (!listing || listing.seller_key === null || listing.repost_of !== null) {
            continue;
        }

        const folded = foldText(listing.title);

        if (folded.length < MIN_FOLDED_TITLE) {
            continue;
        }

        const older = newestGoneWithTitle(sql, listing, folded);

        if (!older) {
            continue;
        }

        setRepostOf(sql, listing.id, older.id);
        insertEvent(sql, {
            runId: input.runId,
            at: input.at,
            listingId: listing.id,
            kind: "repost_linked",
            old: { key: listingKey(older), goneAt: older.gone_at },
        });
        linked++;
    }

    return linked;
}

type Candidate = Pick<ListingRow, "id" | "source" | "source_id" | "title" | "gone_at">;

/**
 * The seller's most recently removed listing with the same folded title, selected through the listings_repost index on
 * the stored folded title: one row, however many gone listings the seller has.
 */
function newestGoneWithTitle(sql: Sql, listing: ListingRow, folded: string): Candidate | null {
    return sql
        .query<Candidate, SQLQueryBindings[]>(
            `SELECT id, source, source_id, title, gone_at FROM listings
             WHERE source = ? AND seller_key = ? AND title_folded = ? AND id != ? AND state = 'gone'
             AND gone_at IS NOT NULL AND gone_at <= ? ORDER BY gone_at DESC LIMIT 1`
        )
        .get(listing.source, listing.seller_key, folded, listing.id, listing.first_seen_at);
}

/** The first listing of a repost chain: the dedupe root of notifications. */
export function repostRoot(sql: Sql, listing: Pick<ListingRow, "id" | "source" | "source_id" | "repost_of">): string {
    let current = listing;
    const visited = new Set<number>([listing.id]);

    while (current.repost_of !== null && !visited.has(current.repost_of)) {
        const parent = sql
            .query<ListingRow, SQLQueryBindings[]>("SELECT * FROM listings WHERE id = ?")
            .get(current.repost_of);

        if (!parent) {
            break;
        }

        visited.add(parent.id);
        current = parent;
    }

    return listingKey(current);
}
