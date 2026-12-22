import type { ReadRequest, StepContext } from "@app/bazar/lib/pipeline/define";
import { defineSourceType, mapStep, pipe } from "@app/bazar/lib/pipeline/define";
import { htmlAttributes, htmlAttrJson } from "@app/bazar/lib/pipeline/types/html-attr-json";
import { httpGet, type TextPage } from "@app/bazar/lib/pipeline/types/http-get";
import { jsonld } from "@app/bazar/lib/pipeline/types/jsonld";
import { productToListing, tileToListing } from "@app/bazar/lib/sources/datart/normalize";
import type { DatartOptions, DatartQuery } from "@app/bazar/lib/sources/datart/schema";
import {
    DATART_PAGE_SIZE,
    datartOptionsSchema,
    datartQuerySchema,
    datartTileSchema,
} from "@app/bazar/lib/sources/datart/schema";
import { defineSource } from "@app/bazar/lib/sources/define";
import { errorText } from "@app/bazar/lib/sources/shared";
import type { ProbeAnswer } from "@app/bazar/lib/sources/types";
import { FetchHttpError } from "@app/fetch/lib/fetcher";
import type { FetchedPage } from "@app/fetch/lib/types";
import { decodeEntities } from "@genesiscz/utils/feed/parse";

const DATART_ORIGIN = "https://www.datart.cz/";
const TILE_ATTRIBUTE = "data-gtm-data-product";
const TILE_ID = /"item_id"\s*:\s*"([^"]+)"/;
/** "<span class="count"><strong>8</strong> produktů" above the tiles: the category's product count. */
const PRODUCT_COUNT = /<span class="count">\s*<strong>([\d\s\u00a0]+)<\/strong>/;
/** A category walk stops here and reports complete: false. */
const DATART_MAX_PAGES = 10;

/** The distinct item ids of a page's tiles, refused ones included, so a full page is seen as full. */
function tileIds(body: string): Set<string> {
    const ids = new Set<string>();

    for (const match of htmlAttributes(body, TILE_ATTRIBUTE).matches) {
        const id = decodeEntities(match.value).match(TILE_ID)?.[1];
        ids.add(id ?? `${match.tagAt}:${match.value}`);
    }

    return ids;
}

function productCount(body: string): number | null {
    const text = body.match(PRODUCT_COUNT)?.[1].replace(/[\s\u00a0]/g, "");
    return text ? Number(text) : null;
}

export function datartPageUrl(url: string, page: number): string {
    const next = new URL(url);
    next.searchParams.set("page", String(page));
    return next.href;
}

/** Page 1 is the category url itself. A 404 or 410 for a later page answers null; any other failure throws. */
async function categoryPage(input: { url: string; page: number; ctx: StepContext }): Promise<FetchedPage | null> {
    const { url, page, ctx } = input;

    try {
        return await ctx.http.get({ url: page === 1 ? url : datartPageUrl(url, page), transport: "auto" });
    } catch (error) {
        if (page > 1 && error instanceof FetchHttpError && (error.status === 404 || error.status === 410)) {
            ctx.log.warn("datart: a next category page is missing", { url, page, status: error.status });
            return null;
        }

        throw error;
    }
}

/**
 * Each category page by page. A page that shows DATART_PAGE_SIZE distinct products or more may go on, so ?page=N is
 * read next, until a page shows fewer. A category of one page is complete when that page is short. A category of
 * several pages is complete only when the pages state one product count and the walk collected that many ids: a page
 * that only repeats ids (the site ignored ?page), an empty or missing (404) next page without a count, a count that
 * changes between pages, the page limit or a missing count leave the read partial, so a listing is never marked
 * removed from a walk that may have skipped it.
 */
const datartCategoryWalk = defineSourceType(
    { kind: "datart-category-walk", describe: "category pages, ?page=N while a page shows 22 products" },
    (step) => () =>
        step<ReadRequest<DatartQuery, DatartOptions>, TextPage[]>(async ({ query }, ctx) => {
            const pages: TextPage[] = [];
            let complete = true;
            let requests = 0;

            for (const url of query.urls) {
                const seen = new Set<string>();
                let total: number | null = null;
                let pagesRead = 0;

                for (let page = 1; ; page++) {
                    if (page > DATART_MAX_PAGES) {
                        ctx.log.warn("datart: category walk hit the page limit", { url, pages: DATART_MAX_PAGES });
                        complete = false;
                        break;
                    }

                    const fetched = await categoryPage({ url, page, ctx });
                    requests++;

                    if (!fetched) {
                        complete = false;
                        break;
                    }

                    pagesRead = page;
                    const ids = tileIds(fetched.body);
                    const fresh = [...ids].filter((id) => !seen.has(id));
                    const count = productCount(fetched.body);

                    if (count !== null && total !== null && count !== total) {
                        ctx.log.warn("datart: the product count changed between pages", {
                            url,
                            page,
                            from: total,
                            to: count,
                        });
                        complete = false;
                    }

                    total ??= count;

                    if (page > 1 && fresh.length === 0) {
                        if (ids.size > 0) {
                            ctx.log.warn("datart: a next category page repeats products already read", { url, page });
                            complete = false;
                        }

                        break;
                    }

                    pages.push({
                        url: fetched.url,
                        status: fetched.status,
                        contentType: fetched.headers["content-type"] ?? null,
                        headers: fetched.headers,
                        body: fetched.body,
                        via: fetched.transport,
                    });

                    for (const id of fresh) {
                        seen.add(id);
                    }

                    if (ids.size < DATART_PAGE_SIZE) {
                        break;
                    }
                }

                if (total !== null && seen.size < total) {
                    ctx.log.warn("datart: the walk collected fewer products than the page states", {
                        url,
                        total,
                        seen: seen.size,
                    });
                    complete = false;
                } else if (total === null && pagesRead > 1) {
                    ctx.log.warn("datart: a category of several pages states no product count", { url });
                    complete = false;
                }
            }

            return { data: pages, coverage: { complete, requests } };
        })
);

const productPage = pipe(mapStep("datart-product-url", (url: string) => [{ url }]))
    .to(httpGet({ transport: "auto" }))
    .to(jsonld({ types: ["Product"] }));

/** The product page's JSON-LD, when the engine knows the listing's url. A shop SKU has no other detail source. */
async function datartDetail(
    input: { id: string; url?: string | null; options: DatartOptions },
    ctx: StepContext
): Promise<ProbeAnswer> {
    const sourceId = input.id;
    const url = input.url;

    if (!url?.startsWith(DATART_ORIGIN)) {
        return { sourceId, state: "unknown", why: "no datart product url known for this id" };
    }

    try {
        const { data } = await productPage.run(url, ctx);
        const product = data[0];

        if (!product) {
            return { sourceId, state: "unknown", why: "the product page has no JSON-LD Product" };
        }

        return { sourceId, state: "alive", listing: productToListing({ id: sourceId, url, product }) };
    } catch (error) {
        ctx.log.warn("datart: detail failed", { id: sourceId, error: errorText(error) });
        return { sourceId, state: "unknown", why: errorText(error) };
    }
}

export const datart = defineSource({
    id: "datart",
    label: "Datart.cz",
    lifecycle: "stock",
    facts: {
        bulkProbe: false,
        descriptionInList: false,
        sellerInList: false,
        soldFlag: false,
        absenceMeansGone: true,
        postedAtReliable: false,
        botProtection: "soft",
        paid: false,
    },
    policy: {
        robots: "allowed",
        checkedAt: "2026-12-01",
        note: "/vyhledavani disallowed; category pages only",
    },
    query: datartQuerySchema,
    options: datartOptionsSchema,
    defaults: {
        pacing: { minGapMs: 5000, jitterMs: 2000, cooldownMinutes: 120 },
        sweep: { everyMinutes: 30, fullEveryMinutes: 0 },
        options: datartOptionsSchema.parse({}),
    },
    routes: {
        // The walk owns the page-size rule, so htmlAttrJson gets no maxPerPage.
        gtm: pipe(datartCategoryWalk())
            .to(
                htmlAttrJson({
                    attribute: TILE_ATTRIBUTE,
                    schema: datartTileSchema,
                    key: (tile) => tile.item_id,
                    refusedId: (value) => value.match(TILE_ID)?.[1],
                })
            )
            .normalize(tileToListing),
    },
    defaultRoute: "gtm",
    probe: async (input) =>
        input.ids.map((sourceId) => ({
            sourceId,
            state: "unknown",
            why: "stock source: decided by complete category reads",
        })),
    detail: datartDetail,
});
