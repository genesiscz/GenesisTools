import { defineSourceType } from "@app/bazar/lib/pipeline/define";
import type { TextPage } from "@app/bazar/lib/pipeline/types/http-get";
import { decodeEntities } from "@genesiscz/utils/feed/parse";
import { SafeJSON } from "@genesiscz/utils/json";
import type { z } from "zod";

/** How far after an attribute the tile's own link and image are looked for, when its element does not close sooner. */
const TILE_CHARS = 8000;
const LINK = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i;
const IMAGE = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i;

/** One decoded attribute value, with the first link and image inside the element that carries the attribute. */
export interface HtmlAttrRow<T> {
    value: T;
    pageUrl: string;
    href: string | null;
    imageUrl: string | null;
}

export interface HtmlAttrJsonOptions<T> {
    attribute: string;
    schema: z.ZodType<T>;
    key: (row: T) => string;
    /** A page with fewer unique rows makes the read not complete (default 1: an empty category page is suspect). */
    minPerPage?: number;
    /** A page with this many rows or more (unique rows plus refused values) may be cut by paging, so the read is not complete. */
    maxPerPage?: number;
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The HTML inside the element that carries the attribute, after the attribute itself: from the attribute's end to the
 * element's closing tag, never past `limit` (the next tile's attribute or TILE_CHARS), so a later link is not taken.
 */
function tileElement(input: { body: string; tagAt: number; attrEnd: number; limit: number }): string {
    const { body, tagAt, attrEnd, limit } = input;
    const name = body.slice(tagAt + 1, tagAt + 40).match(/^([a-z][\w-]*)/i)?.[1];

    if (!name) {
        return body.slice(attrEnd, limit);
    }

    const tags = new RegExp(`<(/?)${name}\\b[^>]*>`, "gi");
    tags.lastIndex = attrEnd;
    let depth = 1;

    for (let tag = tags.exec(body); tag && tag.index < limit; tag = tags.exec(body)) {
        depth += tag[1] ? -1 : 1;

        if (depth === 0) {
            return body.slice(attrEnd, tag.index);
        }
    }

    return body.slice(attrEnd, limit);
}

function firstUrl(tile: string, pattern: RegExp, base: string): string | null {
    const match = tile.match(pattern);
    return absolute(match?.[1] ?? match?.[2], base);
}

function absolute(href: string | undefined, base: string): string | null {
    if (!href) {
        return null;
    }

    const decoded = decodeEntities(href);
    return URL.canParse(decoded, base) ? new URL(decoded, base).href : null;
}

/**
 * JSON kept in an HTML attribute (Datart: data-gtm-data-product='{...}'). The value may be single- or double-quoted
 * and HTML-escaped. Rows repeat across tiles and pages, so they are deduped by key (the first tile wins). A value that
 * is not JSON or fails the schema is counted in coverage.skipped, never dropped silently.
 */
export const htmlAttrJson = defineSourceType(
    { kind: "html-attr-json", describe: "JSON kept in an HTML attribute, deduped by key" },
    (step) =>
        <T>(opts: HtmlAttrJsonOptions<T>) =>
            step<readonly TextPage[], HtmlAttrRow<T>[]>(async (pages, ctx) => {
                const pattern = new RegExp(`\\b${escapeRegExp(opts.attribute)}\\s*=\\s*(?:'([^']*)'|"([^"]*)")`, "g");
                const minPerPage = opts.minPerPage ?? 1;
                const rows = new Map<string, HtmlAttrRow<T>>();
                const skipped: Record<string, number> = {};
                let complete = true;

                for (const page of pages) {
                    const matches = [...page.body.matchAll(pattern)];
                    const pageKeys = new Set<string>();
                    let pageRefused = 0;

                    for (const [index, match] of matches.entries()) {
                        const at = match.index ?? 0;
                        const attrEnd = at + match[0].length;
                        const next = matches[index + 1]?.index;
                        const tile = tileElement({
                            body: page.body,
                            tagAt: page.body.lastIndexOf("<", at),
                            attrEnd,
                            limit: Math.min(
                                next === undefined ? Number.POSITIVE_INFINITY : page.body.lastIndexOf("<", next),
                                attrEnd + TILE_CHARS
                            ),
                        });
                        let parsed: unknown;

                        try {
                            parsed = SafeJSON.parse(decodeEntities(match[1] ?? match[2] ?? ""), { strict: true });
                        } catch (error) {
                            ctx.log.debug("bazar: attribute value is not JSON", {
                                page: page.url,
                                error: String(error),
                            });
                            skipped.attr_json = (skipped.attr_json ?? 0) + 1;
                            pageRefused++;
                            continue;
                        }

                        const result = opts.schema.safeParse(parsed);

                        if (!result.success) {
                            skipped.attr_schema = (skipped.attr_schema ?? 0) + 1;
                            pageRefused++;
                            continue;
                        }

                        const key = opts.key(result.data);
                        pageKeys.add(key);

                        if (rows.has(key)) {
                            continue;
                        }

                        rows.set(key, {
                            value: result.data,
                            pageUrl: page.url,
                            href: firstUrl(tile, LINK, page.url),
                            imageUrl: firstUrl(tile, IMAGE, page.url),
                        });
                    }

                    const tooFew = pageKeys.size < minPerPage;
                    // A refused value may be one more product on a full page, so it counts toward the page limit.
                    const mayBeCut = opts.maxPerPage !== undefined && pageKeys.size + pageRefused >= opts.maxPerPage;

                    if (tooFew || mayBeCut) {
                        complete = false;
                    }
                }

                return { data: [...rows.values()], coverage: { complete: pages.length > 0 && complete, skipped } };
            })
);
