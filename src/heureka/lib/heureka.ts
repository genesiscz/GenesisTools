import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { RequestCache } from "@genesiscz/utils/storage/request-cache";
import { z } from "zod";
import { HEUREKA_HOME, HeurekaTab } from "./browser";
import { looksLikeUrl, parseProductUrl } from "./product-url";
import { parseSearchHtml, rankByQuery } from "./search";
import type { PriceChart, ProductRef, SearchResult } from "./types";

const log = logger.child({ component: "heureka" });

const HOUR = 3600;
/** How long each answer stays fresh, in seconds. */
export const HEUREKA_CACHE_SECONDS = {
    search: 24 * HOUR,
    history: 6 * HOUR,
    /** Which product a query means rarely changes. */
    resolve: 30 * 24 * HOUR,
} as const;

/** Part of the search cache key: a parser change must not serve answers parsed by the old one. */
const SEARCH_PARSER_VERSION = 2;

const GRAPHQL_URL = "https://product-detail-api.heureka.cz/graphql/2";
/** From Heureka's own product-detail bundle; the API has introspection turned off. */
const PRICE_CHART_QUERY =
    "query PriceChart($countryCode: CountryCode!, $categorySlug: String, $productSlug: String!, $productId: ID) " +
    "{ productDetail(countryCode: $countryCode, categorySlug: $categorySlug, productSlug: $productSlug, productId: $productId) " +
    "{ product { localId name minPrice avgPrice priceHistory { date priceMin priceAvg } } } }";

const priceChartSchema = z.object({
    data: z
        .object({
            productDetail: z
                .object({
                    product: z
                        .object({
                            localId: z.string().nullish(),
                            name: z.string().nullish(),
                            minPrice: z.number().nullish(),
                            priceHistory: z
                                .array(
                                    z.object({ date: z.string(), priceMin: z.number(), priceAvg: z.number().nullish() })
                                )
                                .nullish(),
                        })
                        .nullish(),
                })
                .nullish(),
        })
        .nullish(),
    errors: z.array(z.object({ message: z.string() })).nullish(),
});

export class HeurekaError extends Error {
    override name = "HeurekaError";
}

/**
 * Heureka through one browser tab, behind a disk cache (`~/.genesis-tools/heureka/cache/http/`): search pages
 * 24 h, price charts 6 h, which product a query means 30 days. The tab opens on the first request that misses the
 * cache, so a fully cached run never touches the browser. Requests run one after another in that tab.
 */
export class HeurekaClient {
    readonly requests: RequestCache;
    private tab?: Promise<HeurekaTab>;

    constructor(private readonly opts: { port?: number; requests?: RequestCache } = {}) {
        this.requests = opts.requests ?? new RequestCache("heureka");
    }

    private async inTab(): Promise<HeurekaTab> {
        this.tab ??= HeurekaTab.open({ port: this.opts.port });
        return this.tab;
    }

    /** The product cards of a search, in page order. */
    async search(query: string): Promise<SearchResult[]> {
        const words = query.trim();
        return this.requests.get({
            key: `search v${SEARCH_PARSER_VERSION} ${words.toLowerCase()}`,
            maxAgeSeconds: HEUREKA_CACHE_SECONDS.search,
            fetch: async () => {
                const url = `${HEUREKA_HOME}?h%5Bfraze%5D=${encodeURIComponent(words)}`;
                const answer = await (await this.inTab()).fetch(url);
                if (answer.status !== 200) {
                    throw new HeurekaError(
                        `Heureka answered the search "${words}" with HTTP ${answer.status}. Open the www.heureka.cz tab, pass its check, and run again.`
                    );
                }

                const results = parseSearchHtml(answer.text);
                log.debug({ query: words, results: results.length }, "heureka search");
                return results;
            },
        });
    }

    /** A URL as it is, else the search result whose name matches the query best. */
    async resolve(input: string): Promise<ProductRef & { name?: string }> {
        if (looksLikeUrl(input)) {
            const ref = parseProductUrl(input);
            if (!ref) {
                throw new HeurekaError(
                    `"${input}" is not a Heureka product URL (https://<category>.heureka.cz/<product>/).`
                );
            }

            return ref;
        }

        return this.requests.get({
            key: `resolve v${SEARCH_PARSER_VERSION} ${input.trim().toLowerCase()}`,
            maxAgeSeconds: HEUREKA_CACHE_SECONDS.resolve,
            derived: true,
            fetch: async () => {
                const best = rankByQuery(input, await this.search(input))[0];
                if (!best) {
                    throw new HeurekaError(`Heureka found no product for "${input}".`);
                }

                log.debug({ query: input, url: best.url }, "heureka: query resolved");
                return {
                    url: best.url,
                    categorySlug: best.categorySlug,
                    productSlug: best.productSlug,
                    name: best.name,
                };
            },
        });
    }

    /** The weekly price chart of a product (Czech storefront). */
    async priceChart(ref: ProductRef): Promise<PriceChart> {
        return this.requests.get({
            key: `chart CZECHIA ${ref.categorySlug} ${ref.productSlug}`,
            maxAgeSeconds: HEUREKA_CACHE_SECONDS.history,
            fetch: async () => {
                const answer = await (await this.inTab()).fetch(GRAPHQL_URL, {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        "heu-requesting-service": "product-detail-frontend2-client",
                    },
                    body: SafeJSON.stringify({
                        operationName: "PriceChart",
                        query: PRICE_CHART_QUERY,
                        variables: {
                            countryCode: "CZECHIA",
                            categorySlug: ref.categorySlug,
                            productSlug: ref.productSlug,
                        },
                    }),
                });
                if (answer.status !== 200) {
                    throw new HeurekaError(`Heureka's price API answered HTTP ${answer.status} for ${ref.url}.`);
                }

                const parsed = priceChartSchema.parse(SafeJSON.parse(answer.text, { strict: true }));
                const product = parsed.data?.productDetail?.product;
                if (!product) {
                    const why = parsed.errors?.map((e) => e.message).join("; ") || "no product in the answer";
                    throw new HeurekaError(`Heureka has no price chart for ${ref.url}: ${why}`);
                }

                return {
                    localId: product.localId ?? undefined,
                    name: product.name ?? undefined,
                    minPrice: product.minPrice ?? undefined,
                    points: (product.priceHistory ?? []).map((p) => ({
                        date: p.date,
                        priceMin: p.priceMin,
                        priceAvg: p.priceAvg ?? undefined,
                    })),
                };
            },
        });
    }

    async close(): Promise<void> {
        if (this.tab) {
            const tab = await this.tab.catch((error: unknown) => {
                log.debug({ error }, "heureka: the tab never opened, nothing to close");
                return undefined;
            });
            await tab?.close();
        }
    }
}
