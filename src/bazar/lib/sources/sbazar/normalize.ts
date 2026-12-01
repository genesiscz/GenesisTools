import type { SbazarDetail, SbazarItem } from "@app/bazar/lib/sources/sbazar/schema";
import { SBAZAR_BASE_URL } from "@app/bazar/lib/sources/sbazar/schema";
import { pragueLocalToIso, sha256Hex } from "@app/bazar/lib/sources/shared";
import type { Locality, Price, RawListing } from "@app/bazar/lib/types";

/** Fields of the user object that name or picture a person. They never reach the snapshot. */
const PRIVATE_USER_FIELDS = ["portrait_url", "unique_url"];
const PRIVATE_SERVICE_FIELDS = ["shop_name", "shop_description"];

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

function redact(item: SbazarItem): unknown {
    const { user, ...rest } = item;
    const service = Object.fromEntries(
        Object.entries(user.user_service).filter(([key]) => !PRIVATE_SERVICE_FIELDS.includes(key))
    );
    const safeUser = Object.fromEntries(Object.entries(user).filter(([key]) => !PRIVATE_USER_FIELDS.includes(key)));
    const { phone_obfuscated: _phone, ...withoutPhone } = rest;
    return { ...withoutPhone, user: { ...safeUser, user_service: service } };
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
