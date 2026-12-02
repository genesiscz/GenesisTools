import type { Skip } from "@app/bazar/lib/pipeline/define";
import type { BazosAdRow, BazosDetail } from "@app/bazar/lib/sources/bazos/schema";
import { bazosListingUrl } from "@app/bazar/lib/sources/bazos/schema";
import { pragueLocalToIso, sha256Hex, zonedToPragueIso } from "@app/bazar/lib/sources/shared";
import type { Price, RawListing } from "@app/bazar/lib/types";
import type { ParsedFeedItem } from "@genesiscz/utils/feed/parse";

const EXACT_PRICE = /^(\d[\d ]*)\s*(?:kč|,-)?$/i;
/** A Map, so upstream text such as "constructor" never reaches an inherited property. */
const PRICE_WORDS = new Map<string, Price>([
    ["dohodou", { kind: "agreement" }],
    ["v textu", { kind: "in_text" }],
    ["nabídněte", { kind: "offer" }],
    ["zdarma", { kind: "free" }],
]);
/**
 * The only fields of a list row or a detail that reach the snapshot. An allowlist, not a denylist: the schemas keep
 * unknown fields, and a seller name, phone or exact location under a new key must not pass through.
 */
const SNAPSHOT_FIELDS = new Set([
    "id",
    "from",
    "status",
    "topped",
    "title",
    "description",
    "price_formatted",
    "price",
    "price_type",
    "currency",
    "locality",
    "zip_code",
    "category",
    "section",
    "url",
    "images",
    "image_thumbnail",
    "views",
]);
const AD_ID_IN_URL = /\/inzerat\/(\d+)\//;

/** "22 500 Kč" exact, "Dohodou" agreement, "V textu" in_text, "Nabídněte" offer, "Zdarma" free, else unknown. */
export function parseBazosPrice(text: string): Price {
    const clean = text.replace(/\u00a0/g, " ").trim();
    const exact = clean.match(EXACT_PRICE);

    if (exact) {
        const czk = Number(exact[1].replace(/ /g, ""));
        // A run of digits past 2^53 rounds, and a long one becomes Infinity, which JSON writes as null.
        return Number.isSafeInteger(czk) ? { kind: "exact", czk } : { kind: "unknown" };
    }

    return PRICE_WORDS.get(clean.toLowerCase()) ?? { kind: "unknown" };
}

function snapshotFields(row: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(row).filter(([key]) => SNAPSHOT_FIELDS.has(key)));
}

function isTopped(value: string | boolean | undefined): boolean {
    return value === true || value === "true";
}

/** A list or bulk row. A topped ad's "from" is the request time, so its postedAt is null. */
export function adToListing(row: BazosAdRow, _observedAt?: Date): RawListing {
    const topped = isTopped(row.topped);

    return {
        sourceId: row.id,
        url: row.url,
        title: row.title,
        description: null,
        descriptionComplete: false,
        price: parseBazosPrice(row.price_formatted),
        availability: "listed",
        condition: "unknown",
        imageUrl: row.image_thumbnail || null,
        locality: row.locality ? { text: row.locality, zip: null } : null,
        postedAt: topped ? null : pragueLocalToIso(row.from),
        bumpedAt: null,
        topped,
        seller: { key: null, kind: "unknown" },
        attributes: {},
        raw: snapshotFields(row),
    };
}

/** The detail: full description and a seller key (sha256 of name and ZIP). The name itself is never kept. */
export function detailToListing(detail: BazosDetail): RawListing {
    const topped = isTopped(detail.topped);
    const zip = detail.zip_code?.trim() || null;
    const attributes: Record<string, string> = {};

    if (detail.category?.title) {
        attributes.category = detail.category.title;
    }

    if (detail.category?.id) {
        attributes.categoryId = detail.category.id;
    }

    return {
        sourceId: detail.id,
        url: detail.url,
        title: detail.title,
        description: detail.description ?? null,
        descriptionComplete: true,
        price: parseBazosPrice(detail.price_formatted),
        availability: "listed",
        condition: "unknown",
        imageUrl: detail.images?.[0] ?? detail.image_thumbnail ?? null,
        locality: detail.locality ? { text: detail.locality, zip } : null,
        postedAt: topped ? null : zonedToPragueIso(detail.from),
        bumpedAt: null,
        topped,
        seller: { key: detail.name ? sha256Hex(`${detail.name}|${zip ?? ""}`) : null, kind: "unknown" },
        attributes,
        raw: snapshotFields(detail),
    };
}

/** A feed item: "<title>: <price>" in the title, a snippet in the summary. A link off bazos.cz or not https is skipped. */
export function feedItemToListing(item: ParsedFeedItem, _observedAt: Date): RawListing | Skip {
    const url = bazosListingUrl(item.link ?? item.guid);

    if (!url) {
        return { skip: "feed_untrusted_url" };
    }

    const id = new URL(url).pathname.match(AD_ID_IN_URL)?.[1];

    if (!id) {
        return { skip: "feed_no_ad_id" };
    }

    const split = item.title.match(/^(.*):\s*([^:]+)$/);
    const suffixPrice = split ? parseBazosPrice(split[2]) : null;
    const hasPrice = suffixPrice !== null && suffixPrice.kind !== "unknown";

    return {
        sourceId: id,
        url,
        title: hasPrice && split ? split[1].trim() : item.title,
        description: item.summary,
        descriptionComplete: false,
        price: hasPrice ? suffixPrice : { kind: "unknown" },
        availability: "listed",
        condition: "unknown",
        imageUrl: null,
        locality: null,
        postedAt: zonedToPragueIso(item.publishedAt),
        bumpedAt: null,
        topped: false,
        seller: { key: null, kind: "unknown" },
        attributes: {},
        raw: item,
    };
}
