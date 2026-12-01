import type { Skip } from "@app/bazar/lib/pipeline/define";
import type { BazosAdRow, BazosDetail } from "@app/bazar/lib/sources/bazos/schema";
import { BAZOS_BASE_URL } from "@app/bazar/lib/sources/bazos/schema";
import { pragueLocalToIso, sha256Hex, zonedToPragueIso } from "@app/bazar/lib/sources/shared";
import type { Price, RawListing } from "@app/bazar/lib/types";
import type { ParsedFeedItem } from "@genesiscz/utils/feed/parse";

const EXACT_PRICE = /^(\d[\d ]*)\s*(?:kč|,-)?$/i;
const PRICE_WORDS: Record<string, Price> = {
    dohodou: { kind: "agreement" },
    "v textu": { kind: "in_text" },
    nabídněte: { kind: "offer" },
    zdarma: { kind: "free" },
};
/** Seller and exact-location fields of the detail: they never reach the snapshot. */
const PRIVATE_DETAIL_FIELDS = ["name", "phone", "phone_id", "email_id", "latitude", "longitude"];
const AD_ID_IN_URL = /\/inzerat\/(\d+)\//;

/** "22 500 Kč" exact, "Dohodou" agreement, "V textu" in_text, "Nabídněte" offer, "Zdarma" free, else unknown. */
export function parseBazosPrice(text: string): Price {
    const clean = text.replace(/\u00a0/g, " ").trim();
    const exact = clean.match(EXACT_PRICE);

    if (exact) {
        return { kind: "exact", czk: Number(exact[1].replace(/ /g, "")) };
    }

    return PRICE_WORDS[clean.toLowerCase()] ?? { kind: "unknown" };
}

function isTopped(value: string | boolean | undefined): boolean {
    return value === true || value === "true";
}

function absoluteUrl(url: string): string {
    return new URL(url, BAZOS_BASE_URL).href;
}

/** A list or bulk row. A topped ad's "from" is the request time, so its postedAt is null. */
export function adToListing(row: BazosAdRow, _observedAt?: Date): RawListing {
    const topped = isTopped(row.topped);

    return {
        sourceId: row.id,
        url: absoluteUrl(row.url),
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
        raw: row,
    };
}

/** The detail: full description and a seller key (sha256 of name and ZIP). The name itself is never kept. */
export function detailToListing(detail: BazosDetail): RawListing {
    const topped = isTopped(detail.topped);
    const zip = detail.zip_code?.trim() || null;
    const raw = Object.fromEntries(Object.entries(detail).filter(([key]) => !PRIVATE_DETAIL_FIELDS.includes(key)));
    const attributes: Record<string, string> = {};

    if (detail.category?.title) {
        attributes.category = detail.category.title;
    }

    if (detail.category?.id) {
        attributes.categoryId = detail.category.id;
    }

    return {
        sourceId: detail.id,
        url: absoluteUrl(detail.url),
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
        raw,
    };
}

/** A feed item: "<title>: <price>" in the title, a snippet in the summary. */
export function feedItemToListing(item: ParsedFeedItem, _observedAt: Date): RawListing | Skip {
    const link = item.link ?? item.guid;
    const id = link.match(AD_ID_IN_URL)?.[1];

    if (!id) {
        return { skip: "feed_no_ad_id" };
    }

    const split = item.title.match(/^(.*):\s*([^:]+)$/);
    const suffixPrice = split ? parseBazosPrice(split[2]) : null;
    const hasPrice = suffixPrice !== null && suffixPrice.kind !== "unknown";

    return {
        sourceId: id,
        url: absoluteUrl(link),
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
