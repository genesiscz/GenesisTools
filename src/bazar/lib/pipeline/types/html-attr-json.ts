import { defineSourceType } from "@app/bazar/lib/pipeline/define";
import type { TextPage } from "@app/bazar/lib/pipeline/types/http-get";
import { decodeEntities } from "@genesiscz/utils/feed/parse";
import { SafeJSON } from "@genesiscz/utils/json";
import type { z } from "zod";

/** How far after an attribute the tile's own link and image are looked for, when no next tile bounds it. */
const TILE_CHARS = 8000;

/** One decoded attribute value, with the first link and image of its tile (the HTML up to the next attribute). */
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
    /** A page with this many unique rows or more may be cut by paging, so the read is not complete. */
    maxPerPage?: number;
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

                    for (const [index, match] of matches.entries()) {
                        const start = (match.index ?? 0) + match[0].length;
                        const end = matches[index + 1]?.index ?? start + TILE_CHARS;
                        const tile = page.body.slice(start, end);
                        let parsed: unknown;

                        try {
                            parsed = SafeJSON.parse(decodeEntities(match[1] ?? match[2] ?? ""), { strict: true });
                        } catch (error) {
                            ctx.log.debug("bazar: attribute value is not JSON", {
                                page: page.url,
                                error: String(error),
                            });
                            skipped.attr_json = (skipped.attr_json ?? 0) + 1;
                            continue;
                        }

                        const result = opts.schema.safeParse(parsed);

                        if (!result.success) {
                            skipped.attr_schema = (skipped.attr_schema ?? 0) + 1;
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
                            href: absolute(tile.match(/<a\b[^>]*\bhref="([^"]+)"/i)?.[1], page.url),
                            imageUrl: absolute(tile.match(/<img\b[^>]*\bsrc="([^"]+)"/i)?.[1], page.url),
                        });
                    }

                    const tooFew = pageKeys.size < minPerPage;
                    const mayBeCut = opts.maxPerPage !== undefined && pageKeys.size >= opts.maxPerPage;

                    if (tooFew || mayBeCut) {
                        complete = false;
                    }
                }

                return { data: [...rows.values()], coverage: { complete: pages.length > 0 && complete, skipped } };
            })
);
