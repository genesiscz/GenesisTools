import { defineSourceType } from "@app/bazar/lib/pipeline/define";
import type { TextPage } from "@app/bazar/lib/pipeline/types/http-get";
import { decodeEntities, openTags, tagAttributes } from "@genesiscz/utils/feed/parse";
import { SafeJSON } from "@genesiscz/utils/json";
import type { z } from "zod";

/** How far after an attribute the tile's own link and image are looked for, when its element does not close sooner. */
const TILE_CHARS = 8000;
/** Elements that never hold content: a tile carried by one has no body. */
const VOID_ELEMENTS = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "param",
    "source",
    "track",
    "wbr",
]);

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
    /** The source id in the raw value of a tile the schema (or the JSON parser) refused, when it can be read. */
    refusedId?: (value: string) => string | undefined;
    /** A page with fewer unique rows makes the read not complete (default 1: an empty category page is suspect). */
    minPerPage?: number;
    /**
     * A page with this many tiles or more (every value of the attribute, repeats and refused ones included) may be cut
     * by paging, so the read is not complete.
     */
    maxPerPage?: number;
}

/** One element that carries the attribute: where its opening tag starts and ends, and the value as written. */
export interface AttributeMatch {
    tagAt: number;
    tagEnd: number;
    value: string;
}

/**
 * The page with comments, scripts and styles blanked to spaces of the same length: an attribute-shaped string there is
 * no element, and every index still points at the same place in the page.
 */
function markupOnly(body: string): string {
    return body.replace(/<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, (match) =>
        " ".repeat(match.length)
    );
}

/**
 * Every element of a page that carries the attribute under exactly that name, from its opening tags: text inside a
 * comment, a script or a style, and a longer name that ends with it (data-x-product for data-product), never match.
 * markup is the page with that text blanked, for reading inside the element.
 */
export function htmlAttributes(body: string, attribute: string): { markup: string; matches: AttributeMatch[] } {
    const markup = markupOnly(body);
    const wanted = attribute.toLowerCase();
    const matches: AttributeMatch[] = [];

    for (const open of openTags(markup)) {
        const value = tagAttributes(open.attributes).get(wanted);

        if (value !== undefined) {
            matches.push({ tagAt: open.start, tagEnd: open.end, value });
        }
    }

    return { markup, matches };
}

/**
 * The HTML inside the element that carries the attribute: from the end of its opening tag to its closing tag, never
 * past `limit` (the next tile's opening tag or TILE_CHARS), so a later link is not taken.
 */
function tileElement(input: { body: string; tagAt: number; tagEnd: number; limit: number }): string {
    const { body, tagAt, tagEnd, limit } = input;
    const name = body.slice(tagAt + 1, tagAt + 40).match(/^([a-z][\w-]*)/i)?.[1];

    if (!name) {
        return body.slice(tagEnd, limit);
    }

    // HTML ignores a trailing slash on an ordinary element (it may also end an unquoted value): only a void one is empty.
    if (VOID_ELEMENTS.has(name.toLowerCase())) {
        return "";
    }

    // Only the bounded slice is searched, and a longer name (div-widget for div) is another element.
    const scope = body.slice(tagEnd, limit);
    const tags = new RegExp(`<(/?)${name}(?![\\w:-])[^>]*>`, "gi");
    let depth = 1;

    for (let tag = tags.exec(scope); tag; tag = tags.exec(scope)) {
        depth += tag[1] ? -1 : 1;

        if (depth === 0) {
            return scope.slice(0, tag.index);
        }
    }

    return scope;
}

/** The first element called name that carries the attribute, read with exact attribute lookup, as an absolute web URL. */
function tileUrl(input: { tile: string; name: string; attribute: string; base: string }): string | null {
    for (const open of openTags(input.tile)) {
        const value = open.name === input.name ? tagAttributes(open.attributes).get(input.attribute) : undefined;

        if (value) {
            return absolute(value, input.base);
        }
    }

    return null;
}

function absolute(href: string | undefined, base: string): string | null {
    if (!href) {
        return null;
    }

    const decoded = decodeEntities(href);

    if (!URL.canParse(decoded, base)) {
        return null;
    }

    // Remote markup can carry javascript:, data: or file: links; only a web URL may reach a listing.
    const url = new URL(decoded, base);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}

/**
 * JSON kept in an HTML attribute (Datart: data-gtm-data-product='{...}'). The value may be single- or double-quoted
 * and HTML-escaped. Rows repeat across tiles and pages, so they are deduped by key (the first tile wins). A value that
 * is not JSON or fails the schema is counted in coverage.skipped, never dropped silently. coverage.examined counts
 * every tile before the dedupe, so a refused share is measured against the tiles, not against the unique rows.
 */
export const htmlAttrJson = defineSourceType(
    { kind: "html-attr-json", describe: "JSON kept in an HTML attribute, deduped by key" },
    (step) =>
        <T>(opts: HtmlAttrJsonOptions<T>) =>
            step<readonly TextPage[], HtmlAttrRow<T>[]>(async (pages, ctx) => {
                const minPerPage = opts.minPerPage ?? 1;
                const rows = new Map<string, HtmlAttrRow<T>>();
                const skipped: Record<string, number> = {};
                const refusedIds: string[] = [];
                const refuse = (reason: string, value: string) => {
                    skipped[reason] = (skipped[reason] ?? 0) + 1;
                    const id = opts.refusedId?.(decodeEntities(value));

                    if (id !== undefined) {
                        refusedIds.push(id);
                    }
                };
                let complete = true;
                let examined = 0;

                for (const page of pages) {
                    const { markup, matches } = htmlAttributes(page.body, opts.attribute);
                    const pageKeys = new Set<string>();
                    examined += matches.length;

                    for (const [index, match] of matches.entries()) {
                        let parsed: unknown;

                        try {
                            parsed = SafeJSON.parse(decodeEntities(match.value), { strict: true });
                        } catch (error) {
                            ctx.log.debug("bazar: attribute value is not JSON", {
                                page: page.url,
                                error: String(error),
                            });
                            refuse("attr_json", match.value);
                            continue;
                        }

                        const result = opts.schema.safeParse(parsed);

                        if (!result.success) {
                            refuse("attr_schema", match.value);
                            continue;
                        }

                        const key = opts.key(result.data);
                        pageKeys.add(key);

                        if (rows.has(key)) {
                            continue;
                        }

                        const next = matches[index + 1]?.tagAt;
                        const tile = tileElement({
                            body: markup,
                            tagAt: match.tagAt,
                            tagEnd: match.tagEnd,
                            limit: Math.min(next ?? Number.POSITIVE_INFINITY, match.tagEnd + TILE_CHARS),
                        });

                        rows.set(key, {
                            value: result.data,
                            pageUrl: page.url,
                            href: tileUrl({ tile, name: "a", attribute: "href", base: page.url }),
                            imageUrl: tileUrl({ tile, name: "img", attribute: "src", base: page.url }),
                        });
                    }

                    const tooFew = pageKeys.size < minPerPage;
                    // Every tile fills a paging slot, a repeat or a refused value too, so the limit counts tiles, not keys.
                    const mayBeCut = opts.maxPerPage !== undefined && matches.length >= opts.maxPerPage;

                    if (tooFew || mayBeCut) {
                        complete = false;
                    }
                }

                return {
                    data: [...rows.values()],
                    coverage: { complete: pages.length > 0 && complete, skipped, examined },
                    refusedIds,
                };
            })
);
