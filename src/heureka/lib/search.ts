import { parseHTML } from "linkedom";
import { parseProductUrl } from "./product-url";
import type { SearchResult } from "./types";

/** "33 938 – 60 279 Kč" → [33938, 60279]; "359 Kč" → [359, 359]; anything else → []. */
export function parsePriceRange(text: string | null | undefined): number[] {
    const prices = (text ?? "")
        .replace(/\u00a0/g, " ")
        .split(/[–-]/)
        .map((part) => Number(part.replace(/[^\d,]/g, "").replace(",", ".")))
        .filter((value) => Number.isFinite(value) && value > 0);
    if (prices.length === 1) {
        return [prices[0], prices[0]];
    }

    return prices.slice(0, 2);
}

function firstNumber(text: string | null | undefined): number | undefined {
    const match = /(\d[\d\s\u00a0]*)/.exec(text ?? "");
    return match ? Number(match[1].replace(/[\s\u00a0]/g, "")) : undefined;
}

/**
 * Product cards of a Heureka search page (`/?h[fraze]=…`), in page order. Heureka's class names carry a build hash
 * (`Product-module_c-product__price__13-9-0__xoSg2`), so cards are read by stable class fragments and by text
 * ("v 33 obchodech", "128 recenzí"). A card without a product link is skipped.
 */
export function parseSearchHtml(html: string): SearchResult[] {
    const { document } = parseHTML(html);
    const results: SearchResult[] = [];
    const seen = new Set<string>();
    for (const card of document.querySelectorAll("li.c-product-list__item")) {
        const anchors = [...card.querySelectorAll("a[href]")];
        const productLinks = anchors
            .map((a) => ({ text: a.textContent?.trim() ?? "", ref: parseProductUrl(a.getAttribute("href") ?? "") }))
            .filter((hit) => hit.ref !== undefined);
        const ref = productLinks[0]?.ref;
        if (!ref || seen.has(ref.url)) {
            continue;
        }

        seen.add(ref.url);
        // The first product link is often the image; the name is the link text that is not the shop count.
        const name = productLinks.map((hit) => hit.text).find((text) => text && !/^v\s+\d+\s+obchod/i.test(text));
        const categoryLink = anchors.find((a) =>
            /^https:\/\/[a-z0-9-]+\.heureka\.cz\/?$/i.test(a.getAttribute("href") ?? "")
        );
        const priceText = [...card.querySelectorAll('[class*="c-product__price"]')]
            .map((el) => el.textContent ?? "")
            .find((text) => /\d/.test(text) && /Kč/.test(text));
        const [priceMin, priceMax] = parsePriceRange(priceText);
        const texts = [...card.querySelectorAll("a, span, div")].map((el) => el.textContent?.trim() ?? "");
        const shopsText = texts.find((text) => /^v\s+\d+\s+obchod/i.test(text));
        const reviewsText = texts.find((text) => /^\d[\d\s\u00a0]*\s+recenz/i.test(text));
        const ratingText = card.querySelector('[class*="rating-widget__value"]')?.textContent;
        results.push({
            ...ref,
            name: name || ref.productSlug,
            category: categoryLink?.textContent?.trim() || undefined,
            priceMin,
            priceMax,
            shops: firstNumber(shopsText),
            ratingPercent: firstNumber(ratingText),
            reviews: firstNumber(reviewsText),
        });
    }

    return results;
}

function tokens(text: string): string[] {
    return text
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

/**
 * How well a result's name matches the query: the share of query words found in the name, plus a bonus for the
 * query words in order. The first card can be a sponsored product of another model, so page order alone is wrong.
 */
export function matchScore(query: string, name: string): number {
    const wanted = tokens(query);
    if (wanted.length === 0) {
        return 0;
    }

    const have = tokens(name);
    const joined = have.join("");
    const found = wanted.filter((word) => have.includes(word) || joined.includes(word)).length;
    const exact = joined.includes(wanted.join("")) ? 0.5 : 0;
    // A name that ends with the query ("TP-Link Tapo P110M") beats a longer variant of it ("Tapo P110M V2").
    const closes = have.slice(-wanted.length).join("") === wanted.join("") ? 0.25 : 0;
    return found / wanted.length + exact + closes;
}

/** The results ordered by `matchScore`, page order breaking ties. */
export function rankByQuery(query: string, results: SearchResult[]): SearchResult[] {
    return results
        .map((result, index) => ({ result, index, score: matchScore(query, result.name) }))
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .map((entry) => entry.result);
}
