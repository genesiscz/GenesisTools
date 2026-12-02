import { randomUUID } from "node:crypto";
import { ImpersonatedHttpClient, type ImpersonatedResponse } from "@genesiscz/utils/http/impersonate/client";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { RequestCache } from "@genesiscz/utils/storage/request-cache";
import type { z } from "zod";
import { ALZA_CACHE_SECONDS, alzaRequests } from "./requests";
import {
    alternativesResponseSchema,
    categoryResponseSchema,
    discussionResponseSchema,
    facetsResponseSchema,
    placesResponseSchema,
    productResponseSchema,
    reviewsResponseSchema,
    searchResponseSchema,
    whisperResponseSchema,
} from "./schemas";
import { STOREFRONTS, type Storefront, type StorefrontId } from "./storefront";

/**
 * Raw Alza routes (the Android app's REST surface plus the server-rendered listing pages), sent through the
 * Chrome-fingerprint client because Cloudflare answers Bun's fetch with 403. Route inventory and DTO names:
 * lukabudik/alza-mcp-community docs/mobile-endpoint-coverage.md (MIT).
 */

export const WEBAPI = "https://webapi.alza.cz";
export const APP_USER_AGENT = "Alza/2026.17.0 (Android)";

/** `orderBy` of the v5 search body. */
export const SEARCH_SORTS = { relevance: 0, "price-asc": 1, "price-desc": 2, newest: 5, rating: 6 } as const;
export type SearchSort = keyof typeof SEARCH_SORTS;

export class AlzaApiError extends Error {
    constructor(
        message: string,
        readonly status: number
    ) {
        super(message);
        this.name = "AlzaApiError";
    }
}

/** Cookies that outlive one process (the visitor basket is keyed by a cookie, not by Balancer-Guid). */
export interface AlzaCookieJar {
    header(): string | undefined;
    absorb(setCookie: string | undefined): void;
}

export interface AlzaApiOptions {
    storefront?: StorefrontId;
    http?: ImpersonatedHttpClient;
    /** Bearer token for account routes; asked only by requests that pass `withToken`. */
    accessToken?: () => Promise<string | undefined>;
    /** Persisted visitor id for the Balancer-Guid header; a random one per process when absent. */
    visitorId?: string;
    cookies?: AlzaCookieJar;
    /** The counter and disk cache (default: the process-wide `alzaRequests`). */
    requests?: RequestCache;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface JsonRequestInit {
    method?: HttpMethod;
    body?: unknown;
    /** Send the signed-in account's Bearer token when there is one. */
    withToken?: boolean;
    /** Send exactly this token and never ask the token callback (a diagnostic must not refresh). */
    token?: string;
    /** Neither send nor absorb any cookie: not the persisted visitor cookies, not the HTTP client's own jar. */
    noCookies?: boolean;
    /** Serve a stored answer at most this many seconds old, and store a fresh one. Unset: never cached. */
    cacheSeconds?: number;
    /** The disk-cache identity, when the URL carries a per-run part (the visitor id) that does not change the answer. */
    cacheKey?: string;
}

export interface SearchBody {
    term: string;
    page: number;
    sort: SearchSort;
    producerIds?: number[];
}

export class AlzaApi {
    readonly storefront: Storefront;
    readonly visitorId: string;
    readonly http: ImpersonatedHttpClient;
    readonly requests: RequestCache;
    private readonly ownsHttp: boolean;

    constructor(private readonly options: AlzaApiOptions = {}) {
        this.storefront = STOREFRONTS[options.storefront ?? "cz"];
        this.visitorId = options.visitorId ?? randomUUID();
        this.requests = options.requests ?? alzaRequests;
        this.ownsHttp = !options.http;
        this.http = options.http ?? new ImpersonatedHttpClient({ label: "alza" });
    }

    async close(): Promise<void> {
        if (this.ownsHttp) {
            await this.http.close();
        }
    }

    async search(body: SearchBody) {
        return this.json(searchResponseSchema, "/services/restservice.svc/v5/search", {
            method: "POST",
            body: {
                searchTerm: body.term,
                id: 0,
                type: "PRODUCTION",
                typeId: 0,
                orderBy: SEARCH_SORTS[body.sort],
                page: body.page,
                availabilityType: 0,
                selectedBranches: [],
                params: [],
                producers: body.producerIds ?? [],
                sendPrices: false,
            },
            cacheSeconds: ALZA_CACHE_SECONDS.listing,
        });
    }

    async product(id: number) {
        return this.json(productResponseSchema, `/api/router/legacy/catalog/product/${id}`, {
            cacheSeconds: ALZA_CACHE_SECONDS.product,
        });
    }

    /** The route takes a list but answers with the detail of one product. */
    async productByEan(ean: string) {
        return this.json(productResponseSchema, "/services/restservice.svc/v1/getProductByEANlist", {
            method: "POST",
            body: { eanList: [ean] },
        });
    }

    async alternatives(id: number) {
        return this.json(alternativesResponseSchema, `/services/restservice.svc/v1/alternatives/${id}`, {
            cacheSeconds: ALZA_CACHE_SECONDS.product,
        });
    }

    async category(id: number) {
        return this.json(categoryResponseSchema, `/services/restservice.svc/v1/category/${id}?T=CATEGORY&P=0`, {
            cacheSeconds: ALZA_CACHE_SECONDS.product,
        });
    }

    async facets(categoryId: number) {
        return this.json(
            facetsResponseSchema,
            `/services/restservice.svc/v3/params/${categoryId}?type=CATEGORY&typeId=0&search=`,
            { cacheSeconds: ALZA_CACHE_SECONDS.product }
        );
    }

    async reviews(id: number, opts: { limit: number; offset: number }) {
        const query = `country=${this.storefront.country}&limit=${opts.limit}&offset=${opts.offset}`;
        return this.json(reviewsResponseSchema, `${WEBAPI}/api/catalog/commodities/${id}/reviews?${query}`, {
            cacheSeconds: ALZA_CACHE_SECONDS.product,
        });
    }

    async discussion(id: number, opts: { pageStart: number; pageSize: number; parentId?: number }) {
        const query = new URLSearchParams({
            id: String(id),
            pageStart: String(opts.pageStart),
            pageSize: String(opts.pageSize),
        });
        if (opts.parentId !== undefined) {
            query.set("parentId", String(opts.parentId));
        }

        return this.json(
            discussionResponseSchema,
            `/services/restservice.svc/v1/getCommodityDiscussionPosts?${query}`,
            {
                cacheSeconds: ALZA_CACHE_SECONDS.product,
            }
        );
    }

    async whisper(term: string) {
        const query = new URLSearchParams({
            country: this.storefront.country,
            visitor: this.visitorId,
            searchTerm: term,
        });
        return this.json(whisperResponseSchema, `${WEBAPI}/api/anonymous/search/whisperer/v1/whisper?${query}`, {
            cacheSeconds: ALZA_CACHE_SECONDS.listing,
            // The visitor id is new on every CLI run and does not change the suggestions, so it stays out of the key.
            cacheKey: `json GET whisper ${this.storefront.country} ${term}`,
        });
    }

    /** AlzaBox lockers (type 1) nearest to a point, nearest first. */
    async places(opts: { latitude: number; longitude: number; limit: number }) {
        const query =
            `types%5B0%5D=1&latitude=${opts.latitude.toFixed(4)}&longitude=${opts.longitude.toFixed(4)}` +
            `&ordering=0&limit=${opts.limit}&offset=0`;
        return this.json(placesResponseSchema, `/api/salesNetwork/v1/places?${query}`);
    }

    /** A server-rendered storefront page (category listings). */
    async html(pathOrUrl: string, opts: { cacheSeconds?: number } = {}): Promise<{ url: string; html: string }> {
        const url = this.absolute(pathOrUrl);
        return this.requests.get({
            key: `html ${url}`,
            maxAgeSeconds: opts.cacheSeconds,
            fetch: async () => {
                const response = await this.http.request({
                    url,
                    headers: {
                        accept: "text/html,application/xhtml+xml",
                        "accept-language": this.storefront.acceptLanguage,
                    },
                });
                this.assertOk(url, response);
                return { url: response.url || url, html: response.text };
            },
        });
    }

    absolute(pathOrUrl: string): string {
        return pathOrUrl.startsWith("http") ? pathOrUrl : `${this.storefront.baseUrl}${pathOrUrl}`;
    }

    /** One JSON route: the Android app's headers, the persisted cookies, an optional Bearer token, a zod-checked answer. */
    async json<S extends z.ZodType>(schema: S, pathOrUrl: string, init: JsonRequestInit = {}): Promise<z.infer<S>> {
        const url = this.absolute(pathOrUrl);
        const headers: Record<string, string> = {
            accept: "application/json",
            "accept-language": this.storefront.acceptLanguage,
            "user-agent": APP_USER_AGENT,
            "Balancer-Guid": this.visitorId,
        };
        if (init.body !== undefined) {
            headers["content-type"] = "application/json";
        }

        const token = init.token ?? (init.withToken ? await this.options.accessToken?.() : undefined);
        if (token) {
            headers.authorization = `Bearer ${token}`;
        }

        const cookie = init.noCookies ? undefined : this.options.cookies?.header();
        if (cookie) {
            headers.cookie = cookie;
        }

        const method = init.method ?? "GET";
        const body = init.body === undefined ? undefined : SafeJSON.stringify(init.body);
        // The cache holds the schema-checked answer, never the raw body: fields the schema drops (a question author's
        // userEmail) never reach the disk, and a non-JSON or reshaped answer throws inside fetch and is not stored.
        // "parsed" in the key keeps an older raw-text entry from being read as an answer.
        return this.requests.get({
            key: `parsed ${init.cacheKey ?? `json ${method} ${url} ${body ?? ""}`}`,
            maxAgeSeconds: init.cacheSeconds,
            // An answer read with the token belongs to the account: owner-only on disk, removed at sign-out.
            personal: Boolean(token),
            fetch: async () => {
                // A request that carries the token follows no redirect: a hop could take the token to another host.
                const response = await this.http.request({
                    url,
                    method,
                    headers,
                    body,
                    noCookies: init.noCookies,
                    followRedirects: !token,
                });
                if (!init.noCookies) {
                    this.options.cookies?.absorb(response.headers["set-cookie"]);
                }

                this.assertOk(url, response);
                return this.parseJson(schema, url, response.text);
            },
        });
    }

    private parseJson<S extends z.ZodType>(schema: S, url: string, text: string): z.infer<S> {
        let parsed: unknown = null;
        try {
            if (text.trim() !== "") {
                parsed = SafeJSON.parse(text, { strict: true });
            }
        } catch (error) {
            logger.warn({ error, url, head: text.slice(0, 200) }, "alza answered non-JSON");
            throw new AlzaApiError(`Alza answered ${url} with a non-JSON body`, 200);
        }

        const result = schema.safeParse(parsed);
        if (!result.success) {
            logger.warn({ url, issues: result.error.issues.slice(0, 5) }, "alza response shape changed");
            throw new AlzaApiError(`Alza changed the response shape of ${url}: ${result.error.message}`, 200);
        }

        return result.data;
    }

    private assertOk(url: string, response: ImpersonatedResponse): void {
        if (response.status >= 200 && response.status < 300) {
            return;
        }

        if (response.status === 401) {
            logger.warn({ url, status: 401 }, "alza refused the request as unauthenticated");
            throw new AlzaApiError(
                `Alza answered ${new URL(url).pathname} with HTTP 401 (not signed in or the token was rejected)`,
                401
            );
        }

        const challenged = response.status === 403 && response.text.includes("<html");
        logger.warn({ url, status: response.status, challenged }, "alza request failed");
        throw new AlzaApiError(
            challenged
                ? `Cloudflare refused ${url} (HTTP 403). Retry later, or from another network.`
                : `Alza answered ${url} with HTTP ${response.status}: ${response.text.slice(0, 160)}`,
            response.status
        );
    }
}
