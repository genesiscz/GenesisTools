import type { SbazarDetail, SbazarItem } from "@app/bazar/lib/sources/sbazar/schema";
import { SBAZAR_BASE_URL } from "@app/bazar/lib/sources/sbazar/schema";
import { pragueLocalToIso, sha256Hex } from "@app/bazar/lib/sources/shared";
import type { Locality, Price, RawListing } from "@app/bazar/lib/types";

/**
 * The only fields of an item that reach the snapshot. An allowlist, not a denylist: the schemas keep unknown fields, so
 * a seller id, a name, a phone or a street address under any key, today's or a new one, must not pass through.
 */
const SNAPSHOT_FIELDS = [
    "id",
    "name",
    "price",
    "price_by_agreement",
    "create_date",
    "edit_date",
    "sorting_date",
    "is_reserved",
    "topped",
    "seo_name",
    "description",
    "status",
    "deactivation_reason",
] as const;
/** The coarse place only: never the address, street or house number the locality object may also carry. */
const LOCALITY_FIELDS = ["municipality", "district", "region", "zip"] as const;
const CATEGORY_FIELDS = ["id", "name", "seo_name"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pick(value: unknown, fields: readonly string[]): Record<string, unknown> | null {
    if (!isRecord(value)) {
        return null;
    }

    return Object.fromEntries(
        fields.filter((field) => Object.hasOwn(value, field)).map((field) => [field, value[field]])
    );
}

function sbazarPrice(item: SbazarItem): Price {
    if (item.price_by_agreement || item.price <= 0) {
        return { kind: "agreement" };
    }

    return { kind: "exact", czk: item.price };
}

function localityOf(item: SbazarItem): Locality | null {
    const place = item.locality;
    const text = place?.municipality || place?.district || place?.region;

    if (!text) {
        return null;
    }

    return { text, zip: place?.zip?.trim() || null };
}

function imageOf(item: SbazarItem): string | null {
    const url = item.images?.[0]?.url;

    if (!url) {
        return null;
    }

    return url.startsWith("//") ? `https:${url}` : url;
}

/** The snapshot payload, built from allowlists. The seller is the shop slug the listing URL already shows, never its id. */
function redact(item: SbazarItem): unknown {
    return {
        ...pick(item, SNAPSHOT_FIELDS),
        category: pick(item.category, CATEGORY_FIELDS),
        locality: pick(item.locality, LOCALITY_FIELDS),
        images: item.images?.map((image) => ({ url: image.url })) ?? [],
        user: { user_service: { shop_url: item.user.user_service.shop_url } },
    };
}

export function sbazarItemUrl(item: SbazarItem): string {
    return `${SBAZAR_BASE_URL}/${encodeURIComponent(item.user.user_service.shop_url)}/detail/${item.seo_name}`;
}

/** A search row. Price 0 or price_by_agreement is "agreement", never a real price. */
export function itemToListing(item: SbazarItem, _observedAt?: Date): RawListing {
    return {
        sourceId: String(item.id),
        url: sbazarItemUrl(item),
        title: item.name,
        description: null,
        descriptionComplete: false,
        price: sbazarPrice(item),
        availability: item.is_reserved ? "reserved" : "listed",
        condition: "unknown",
        imageUrl: imageOf(item),
        locality: localityOf(item),
        postedAt: pragueLocalToIso(item.create_date),
        bumpedAt: pragueLocalToIso(item.sorting_date),
        topped: item.topped ?? false,
        seller: { key: sha256Hex(String(item.user.id)), kind: "unknown" },
        attributes: {},
        raw: redact(item),
    };
}

/** The item endpoint: the same row plus the full description. */
export function detailToListing(detail: SbazarDetail): RawListing {
    return { ...itemToListing(detail), description: detail.description ?? null, descriptionComplete: true };
}
