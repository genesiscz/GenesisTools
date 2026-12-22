import type { Skip } from "@app/bazar/lib/pipeline/define";
import type { HtmlAttrRow } from "@app/bazar/lib/pipeline/types/html-attr-json";
import type { DatartTile } from "@app/bazar/lib/sources/datart/schema";
import type { Availability, Condition, RawListing } from "@app/bazar/lib/types";
import type { JsonLdProduct } from "@app/fetch/lib/jsonld";

/** Maps, not plain objects: a key from the page such as "constructor" must not reach an inherited property. */
const SCHEMA_AVAILABILITY = new Map<string, Availability>([
    ["InStock", "in_stock"],
    ["OnlineOnly", "in_stock"],
    ["LimitedAvailability", "in_stock"],
    ["OutOfStock", "out_of_stock"],
    ["SoldOut", "out_of_stock"],
    ["Discontinued", "out_of_stock"],
    ["PreOrder", "preorder"],
    ["BackOrder", "preorder"],
]);
const SCHEMA_CONDITION = new Map<string, Condition>([
    ["NewCondition", "new"],
    ["UsedCondition", "used"],
    ["RefurbishedCondition", "refurbished"],
    ["DamagedCondition", "used"],
]);

const DATART_HOST = "www.datart.cz";

/** A Datart storefront link: https on the shop's own host. Another host, plain http, javascript: or data: is null. */
export function datartUrl(value: string | null | undefined, base = `https://${DATART_HOST}/`): string | null {
    if (!value || !URL.canParse(value, base)) {
        return null;
    }

    const url = new URL(value, base);
    // The origin, not the host: the same host on another port is another service. A blob: URL takes the origin of
    // the URL inside it, so the scheme is checked too.
    return url.protocol === "https:" && url.origin === `https://${DATART_HOST}` ? url.href : null;
}

/** No stated condition is "new" (Datart sells new goods); a stated one this table does not know is "unknown". */
export function datartCondition(condition: string | null | undefined): Condition {
    if (!condition) {
        return "new";
    }

    return SCHEMA_CONDITION.get(condition) ?? "unknown";
}

/** "Ihned k odeslání" in stock, "Není skladem" out of stock, "Očekáváme do ..." preorder, anything else unknown. */
export function datartAvailability(state: string | undefined): Availability {
    const text = state?.trim() ?? "";

    if (text.startsWith("Ihned k odeslání")) {
        return "in_stock";
    }

    if (text.startsWith("Není skladem")) {
        return "out_of_stock";
    }

    if (text.startsWith("Očekáváme")) {
        return "preorder";
    }

    return "unknown";
}

/** A category tile. Its url and image come from the tile's own link, because the tile JSON has neither. */
export function tileToListing(row: HtmlAttrRow<DatartTile>, _observedAt: Date): RawListing | Skip {
    const tile = row.value;

    const url = datartUrl(row.href);

    if (!url) {
        return { skip: "tile_without_link", blocksComplete: true };
    }

    const attributes: Record<string, string> = { sku: tile.item_id };

    if (tile.item_availability_store) {
        attributes.stockDetail = tile.item_availability_store;
    }

    if (tile.item_brand) {
        attributes.brand = tile.item_brand;
    }

    if (tile.item_category) {
        attributes.category = tile.item_category.split("%s%").join(" > ");
    }

    return {
        sourceId: tile.item_id,
        url,
        title: tile.item_name,
        description: null,
        descriptionComplete: false,
        price: tile.price > 0 ? { kind: "exact", czk: tile.price } : { kind: "unknown" },
        availability: datartAvailability(tile.item_availability_state),
        condition: "new",
        imageUrl: row.imageUrl,
        locality: null,
        postedAt: null,
        bumpedAt: null,
        topped: false,
        seller: { key: null, kind: "shop" },
        attributes,
        raw: tile,
    };
}

/** The product page's JSON-LD Product. Its description is cut to 500 characters by the extractor. */
export function productToListing(input: { id: string; url: string; product: JsonLdProduct }): RawListing {
    const { id, url, product } = input;
    const offer = product.offers[0];
    const attributes: Record<string, string> = { sku: id };

    for (const [key, value] of [
        ["gtin", product.gtin],
        ["mpn", product.mpn],
        ["brand", product.brand],
    ] as const) {
        if (value) {
            attributes[key] = value;
        }
    }

    return {
        sourceId: id,
        url: datartUrl(product.url, url) ?? url,
        title: product.name ?? id,
        description: product.description,
        descriptionComplete: false,
        price: offer?.price ? { kind: "exact", czk: offer.price } : { kind: "unknown" },
        availability: SCHEMA_AVAILABILITY.get(offer?.availability ?? "") ?? "unknown",
        condition: datartCondition(offer?.condition),
        imageUrl: product.images[0] ?? null,
        locality: null,
        postedAt: null,
        bumpedAt: null,
        topped: false,
        seller: { key: null, kind: "shop" },
        attributes,
        raw: product,
    };
}
