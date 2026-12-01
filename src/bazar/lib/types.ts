/**
 * Observed facts about one listing, shared by bazaar ads (Bazos, Sbazar) and shop products (Datart).
 * Nothing here is derived: the class, the verdict and the events live in the store.
 */

export type Price =
    | { kind: "exact"; czk: number }
    /** "Dohodou", Sbazar price_by_agreement, or a Sbazar price of 0. */
    | { kind: "agreement" }
    /** "V textu": the price is in the description. */
    | { kind: "in_text" }
    /** "Nabídněte": the seller waits for offers. */
    | { kind: "offer" }
    | { kind: "free" }
    /** An auction's current bid. Never compared with an asking price. */
    | { kind: "auction_bid"; czk: number }
    | { kind: "unknown" };

export type PriceKind = Price["kind"];

export const AVAILABILITIES = ["listed", "reserved", "in_stock", "out_of_stock", "preorder", "unknown"] as const;
export type Availability = (typeof AVAILABILITIES)[number];

export type Condition = "new" | "used" | "refurbished" | "unknown";

export interface Locality {
    text: string;
    zip: string | null;
}

export interface Seller {
    /** sha256 of the source's seller id. A name or a phone number is never stored. */
    key: string | null;
    kind: "private" | "shop" | "unknown";
}

export interface RawListing {
    /** The id inside its source: "227167155" (Bazos), "236378116" (Sbazar), "SONPS5PRO" (Datart). */
    sourceId: string;
    url: string;
    title: string;
    description: string | null;
    /** false while only a list row or a snippet was read, so the classifier knows what it saw. */
    descriptionComplete: boolean;
    price: Price;
    availability: Availability;
    condition: Condition;
    imageUrl: string | null;
    locality: Locality | null;
    /** The source's claim. Bazos: null for a topped ad, because its "from" is then the request time. */
    postedAt: string | null;
    /** Sbazar sorting_date: moves when the seller bumps the ad. */
    bumpedAt: string | null;
    /** A flag, never a change. */
    topped: boolean;
    seller: Seller;
    /** Shop facts and parsed hints: sku, mpn, gtin, storage, grade, stockDetail. */
    attributes: Record<string, string>;
    /** Goes to the snapshot file only, never to the database. */
    raw: unknown;
}

export const EVENT_KINDS = [
    "created",
    "removed",
    "relisted",
    "repost_linked",
    "price_changed",
    "reserved",
    "unreserved",
    "restocked",
    "sold_out",
    "delisted",
    "edited",
    "bumped",
    "reclassified",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];
