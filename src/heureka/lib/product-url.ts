import type { ProductRef } from "./types";

/** Subdomains of heureka.cz that are not product categories. */
const SERVICE_HOSTS = new Set(["www", "akce", "ucet", "sluzby", "auth"]);
const PRODUCT_URL = /^https:\/\/([a-z0-9-]+)\.heureka\.cz\/([^?#/]+)\/?$/i;

/**
 * `https://televize.heureka.cz/lg-oled65c64la_2/` → the category slug (the subdomain) and the product slug (the one
 * path segment). Undefined for a service host, a deeper path or another site. A query string or fragment is ignored.
 */
export function parseProductUrl(raw: string): ProductRef | undefined {
    const url = raw.trim().replace(/[?#].*$/, "");
    const match = PRODUCT_URL.exec(url);
    if (!match) {
        return undefined;
    }

    const categorySlug = match[1].toLowerCase();
    if (SERVICE_HOSTS.has(categorySlug)) {
        return undefined;
    }

    return {
        url: `https://${categorySlug}.heureka.cz/${match[2]}/`,
        categorySlug,
        productSlug: match[2],
    };
}

/** True when the input looks like a URL rather than search words. */
export function looksLikeUrl(input: string): boolean {
    return /^https?:\/\//i.test(input.trim());
}
