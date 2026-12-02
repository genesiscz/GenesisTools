import type { SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Sql } from "@app/bazar/lib/store/db";
import { stringRecord, toJson } from "@app/bazar/lib/store/json";
import type { ListingRow, ListingState } from "@app/bazar/lib/store/schema";
import { AVAILABILITIES, type Availability, type Price, type RawListing } from "@app/bazar/lib/types";
import { removeDiacritics } from "@genesiscz/utils/string";

type Params = SQLQueryBindings[];

/** "bazos:227301544" */
export type ListingKey = `${string}:${string}`;

export function listingKey(row: Pick<ListingRow, "source" | "source_id">): ListingKey {
    return `${row.source}:${row.source_id}`;
}

export function parseListingKey(key: string): { source: string; sourceId: string } | null {
    const at = key.indexOf(":");

    if (at <= 0 || at === key.length - 1) {
        return null;
    }

    return { source: key.slice(0, at), sourceId: key.slice(at + 1) };
}

/** Lower case, no diacritics, every run of non-alphanumerics one space. */
export function foldText(text: string): string {
    return removeDiacritics(text.toLowerCase())
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function shortHash(text: string): string {
    return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Two parts: the folded title, and the folded description only when it is complete. A snippet never moves the
 * hash, so a list read after a detail fetch is not an edit.
 */
export function contentHash(input: {
    title: string;
    description: string | null;
    descriptionComplete: boolean;
}): string {
    const desc = input.descriptionComplete && input.description ? shortHash(foldText(input.description)) : "";
    return `${shortHash(foldText(input.title))}:${desc}`;
}

export function splitContentHash(hash: string): { title: string; description: string } {
    const at = hash.indexOf(":");

    if (at < 0) {
        return { title: hash, description: "" };
    }

    return { title: hash.slice(0, at), description: hash.slice(at + 1) };
}

export function rowPrice(row: Pick<ListingRow, "price_kind" | "price_czk">): Price {
    switch (row.price_kind) {
        case "exact":
            return row.price_czk === null ? { kind: "unknown" } : { kind: "exact", czk: row.price_czk };
        case "auction_bid":
            return row.price_czk === null ? { kind: "unknown" } : { kind: "auction_bid", czk: row.price_czk };
        case "agreement":
            return { kind: "agreement" };
        case "in_text":
            return { kind: "in_text" };
        case "offer":
            return { kind: "offer" };
        case "free":
            return { kind: "free" };
        default:
            return { kind: "unknown" };
    }
}

export function priceCzk(price: Price): number | null {
    return price.kind === "exact" || price.kind === "auction_bid" ? price.czk : null;
}

export function rowAvailability(row: Pick<ListingRow, "availability">): Availability {
    const found = AVAILABILITIES.find((value) => value === row.availability);
    return found ?? "unknown";
}

export function rowAttributes(row: Pick<ListingRow, "attributes_json">): Record<string, string> {
    return stringRecord(row.attributes_json);
}

export function getListing(sql: Sql, id: number): ListingRow | null {
    return sql.query<ListingRow, Params>("SELECT * FROM listings WHERE id = ?").get(id);
}

export function getListingBySourceId(sql: Sql, source: string, sourceId: string): ListingRow | null {
    return sql
        .query<ListingRow, Params>("SELECT * FROM listings WHERE source = ? AND source_id = ?")
        .get(source, sourceId);
}

export function getListingByKey(sql: Sql, key: string): ListingRow | null {
    const parsed = parseListingKey(key);

    if (!parsed) {
        return null;
    }

    return getListingBySourceId(sql, parsed.source, parsed.sourceId);
}

export function getListingsByIds(sql: Sql, ids: readonly number[]): ListingRow[] {
    if (ids.length === 0) {
        return [];
    }

    const out: ListingRow[] = [];

    for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const marks = chunk.map(() => "?").join(", ");
        out.push(...sql.query<ListingRow, Params>(`SELECT * FROM listings WHERE id IN (${marks})`).all(...chunk));
    }

    return out;
}

/** The observed columns a RawListing sets. */
export interface ObservedColumns {
    url: string;
    title: string;
    description: string | null;
    description_complete: number;
    price_kind: string;
    price_czk: number | null;
    availability: string;
    condition: string;
    topped: number;
    locality: string | null;
    zip: string | null;
    image_url: string | null;
    seller_key: string | null;
    seller_kind: string;
    posted_at: string | null;
    bumped_at: string | null;
    attributes_json: string;
    content_hash: string;
}

export function observedColumns(raw: RawListing): ObservedColumns {
    return {
        url: raw.url,
        title: raw.title,
        description: raw.description,
        description_complete: raw.descriptionComplete ? 1 : 0,
        price_kind: raw.price.kind,
        price_czk: priceCzk(raw.price),
        availability: raw.availability,
        condition: raw.condition,
        topped: raw.topped ? 1 : 0,
        locality: raw.locality?.text ?? null,
        zip: raw.locality?.zip ?? null,
        image_url: raw.imageUrl,
        seller_key: raw.seller.key,
        seller_kind: raw.seller.kind,
        posted_at: raw.postedAt,
        bumped_at: raw.bumpedAt,
        attributes_json: toJson(raw.attributes),
        content_hash: contentHash(raw),
    };
}

export function insertListing(
    sql: Sql,
    input: { source: string; sourceId: string; columns: ObservedColumns; runId: number; at: string; seeded: boolean }
): number {
    const c = input.columns;
    const result = sql
        .query<never, Params>(
            `INSERT INTO listings (source, source_id, url, title, description, description_complete, price_kind, price_czk,
                availability, condition, topped, locality, zip, image_url, seller_key, seller_kind, posted_at, bumped_at,
                attributes_json, content_hash, state, seeded, first_seen_run, first_seen_at, last_seen_run, last_seen_at,
                title_folded)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`
        )
        .run(
            input.source,
            input.sourceId,
            c.url,
            c.title,
            c.description,
            c.description_complete,
            c.price_kind,
            c.price_czk,
            c.availability,
            c.condition,
            c.topped,
            c.locality,
            c.zip,
            c.image_url,
            c.seller_key,
            c.seller_kind,
            c.posted_at,
            c.bumped_at,
            c.attributes_json,
            c.content_hash,
            input.seeded ? 1 : 0,
            input.runId,
            input.at,
            input.runId,
            input.at,
            foldText(c.title)
        );
    return Number(result.lastInsertRowid);
}

export function updateObserved(sql: Sql, id: number, c: ObservedColumns): void {
    sql.query<never, Params>(
        `UPDATE listings SET url = ?, title = ?, description = ?, description_complete = ?, price_kind = ?, price_czk = ?,
            availability = ?, condition = ?, topped = ?, locality = ?, zip = ?, image_url = ?, seller_key = ?,
            seller_kind = ?, posted_at = ?, bumped_at = ?, attributes_json = ?, content_hash = ?, title_folded = ?
         WHERE id = ?`
    ).run(
        c.url,
        c.title,
        c.description,
        c.description_complete,
        c.price_kind,
        c.price_czk,
        c.availability,
        c.condition,
        c.topped,
        c.locality,
        c.zip,
        c.image_url,
        c.seller_key,
        c.seller_kind,
        c.posted_at,
        c.bumped_at,
        c.attributes_json,
        c.content_hash,
        foldText(c.title),
        id
    );
}

/** Seen by a read of this run: active again, the absence counter cleared. */
export function markSeen(sql: Sql, input: { id: number; runId: number; at: string }): void {
    sql.query<never, Params>(
        `UPDATE listings SET state = 'active', last_seen_run = ?, last_seen_at = ?, missing_since_run = NULL,
            absent_reads = 0, gone_at = NULL, gone_reason = NULL
         WHERE id = ?`
    ).run(input.runId, input.at, input.id);
}

export function setListingState(
    sql: Sql,
    input: { id: number; state: ListingState; runId: number; at: string; goneReason?: string }
): void {
    if (input.state === "gone") {
        sql.query<never, Params>(
            "UPDATE listings SET state = 'gone', gone_at = ?, gone_reason = ?, last_probed_at = ? WHERE id = ?"
        ).run(input.at, input.goneReason ?? null, input.at, input.id);
        return;
    }

    if (input.state === "missing") {
        sql.query<never, Params>(
            `UPDATE listings SET state = 'missing', missing_since_run = COALESCE(missing_since_run, ?),
                absent_reads = absent_reads + 1 WHERE id = ?`
        ).run(input.runId, input.id);
        return;
    }

    sql.query<never, Params>(
        "UPDATE listings SET state = 'active', missing_since_run = NULL, absent_reads = 0, last_probed_at = ? WHERE id = ?"
    ).run(input.at, input.id);
}

/** Records a probe attempt, whatever it answered, so the next run asks the listings that waited longest first. */
export function markProbed(sql: Sql, input: { source: string; sourceIds: readonly string[]; at: string }): void {
    for (let i = 0; i < input.sourceIds.length; i += 500) {
        const chunk = input.sourceIds.slice(i, i + 500);
        const marks = chunk.map(() => "?").join(", ");
        sql.query<never, Params>(
            `UPDATE listings SET last_probed_at = ? WHERE source = ? AND source_id IN (${marks})`
        ).run(input.at, input.source, ...chunk);
    }
}

export function setRepostOf(sql: Sql, id: number, repostOf: number): void {
    sql.query<never, Params>("UPDATE listings SET repost_of = ? WHERE id = ? AND repost_of IS NULL").run(repostOf, id);
}

export function linkQuery(sql: Sql, input: { listingId: number; queryId: number; runId: number }): void {
    sql.query<never, Params>(
        `INSERT INTO listing_queries (listing_id, query_id, last_seen_run) VALUES (?, ?, ?)
         ON CONFLICT (listing_id, query_id) DO UPDATE SET last_seen_run = excluded.last_seen_run`
    ).run(input.listingId, input.queryId, input.runId);
}

/** Listings a query has returned that are not gone. */
export function liveListingsOfQuery(sql: Sql, queryId: number): ListingRow[] {
    return sql
        .query<ListingRow, Params>(
            `SELECT l.* FROM listings l JOIN listing_queries lq ON lq.listing_id = l.id
             WHERE lq.query_id = ? AND l.state != 'gone'`
        )
        .all(queryId);
}

export interface ListListingsInput {
    profile: string;
    classes?: readonly string[];
    states?: readonly ListingState[];
    source?: string;
    limit: number;
}

export interface ListingWithClass extends ListingRow {
    class: string | null;
    confidence: number | null;
    decided_by: string | null;
}

export function listListings(sql: Sql, input: ListListingsInput): ListingWithClass[] {
    const where: string[] = [];
    const params: Params = [input.profile];

    if (input.classes && input.classes.length > 0) {
        where.push(`lc.class IN (${input.classes.map(() => "?").join(", ")})`);
        params.push(...input.classes);
    }

    if (input.states && input.states.length > 0) {
        where.push(`l.state IN (${input.states.map(() => "?").join(", ")})`);
        params.push(...input.states);
    }

    if (input.source) {
        where.push("l.source = ?");
        params.push(input.source);
    }

    params.push(input.limit);
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return sql
        .query<ListingWithClass, Params>(
            `SELECT l.*, lc.class, lc.confidence, lc.decided_by FROM listings l
             LEFT JOIN listing_class lc ON lc.listing_id = l.id AND lc.profile = ?
             ${clause}
             ORDER BY l.price_czk IS NULL, l.price_czk, l.id DESC LIMIT ?`
        )
        .all(...params);
}

export function rawFromRow(row: ListingRow): RawListing {
    return {
        sourceId: row.source_id,
        url: row.url,
        title: row.title,
        description: row.description,
        descriptionComplete: row.description_complete === 1,
        price: rowPrice(row),
        availability: rowAvailability(row),
        condition:
            row.condition === "new" || row.condition === "used" || row.condition === "refurbished"
                ? row.condition
                : "unknown",
        imageUrl: row.image_url,
        locality: row.locality === null ? null : { text: row.locality, zip: row.zip },
        postedAt: row.posted_at,
        bumpedAt: row.bumped_at,
        topped: row.topped === 1,
        seller: {
            key: row.seller_key,
            kind: row.seller_kind === "private" || row.seller_kind === "shop" ? row.seller_kind : "unknown",
        },
        attributes: rowAttributes(row),
        raw: null,
    };
}
