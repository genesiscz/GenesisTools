import { mapPool } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { parseHTML } from "linkedom";
import { type AlzaApi, AlzaApiError, type SearchSort } from "./api";
import { ALZA_CACHE_SECONDS } from "./requests";
import type { CommodityCard, DiscussionPostRaw, ProductDetailRaw, ReviewItem } from "./schemas";
import type {
    CategoryFilters,
    CategoryInfo,
    ListingPage,
    ProductDetail,
    ProductSummary,
    Question,
    QuestionsResult,
    Review,
    ReviewsResult,
    Suggestions,
} from "./types";

const SEARCH_PAGE_SIZE = 25;
const REVIEWS_PAGE_SIZE = 50;
const QUESTIONS_PAGE_SIZE = 25;
const MAX_PAGES = 20;
/** Pages an `--all` category read takes at most (about 24 products each). */
export const CATEGORY_ALL_MAX_PAGES = 60;
/** Listing pages read at once by an `--all` read: Alza tolerates a few, never an unbounded burst. */
const LISTING_JOBS = 3;

/** "2 249,-", "1 859 Kč", "149,90 €" → 2249, 1859, 149.9. */
export function parsePrice(text: string | null | undefined): number | undefined {
    if (!text) {
        return undefined;
    }

    const cleaned = text
        .replace(/[\s ]/g, "")
        .replace(/,-$/, "")
        .replace(/[^\d,.-]/g, "");
    const normalized = cleaned.includes(",") ? cleaned.replace(/\./g, "").replace(",", ".") : cleaned;
    const value = Number.parseFloat(normalized);
    return Number.isFinite(value) && value > 0 ? value : undefined;
}

function discountOf(price: number | undefined, original: number | undefined): number | undefined {
    if (!price || !original || original <= price) {
        return undefined;
    }

    return Math.floor((1 - price / original) * 100);
}

/** A product code (`AUPR65708`), a numeric id (`9383715`) or a product URL (`…-d9383715.htm`, `?dq=9383715`). */
export function productIdFromRef(ref: string): number | undefined {
    const trimmed = ref.trim();
    if (/^\d+$/.test(trimmed)) {
        return Number(trimmed);
    }

    const match = /[-/]d(\d+)\.htm/i.exec(trimmed) ?? /[?&]dq=(\d+)/i.exec(trimmed);
    return match ? Number(match[1]) : undefined;
}

export function cardToSummary(card: CommodityCard, currency: string, baseUrl: string): ProductSummary {
    const price = card.priceNoCurrency ?? card.priceInfoV2?.priceNoCurrency ?? parsePrice(card.price);
    const originalPrice = parsePrice(card.cprice ?? card.priceInfoV2?.comparePrice);
    return {
        id: card.id,
        code: card.code,
        name: card.name,
        url: card.url ?? `${baseUrl}/-d${card.id}.htm`,
        spec: card.spec ?? undefined,
        image: card.img ?? undefined,
        price,
        originalPrice: originalPrice && price && originalPrice > price ? originalPrice : undefined,
        discountPercent: discountOf(price, originalPrice),
        badge: card.priceInfoV2?.headerText ?? (card.is_action ? (card.action_name ?? undefined) : undefined),
        availability: card.avail ?? undefined,
        inStock: card.can_buy ?? undefined,
        rating: card.rating || undefined,
        ratingCount: card.ratingCount || undefined,
        currency,
    };
}

function detailToProduct(raw: ProductDetailRaw, currency: string, baseUrl: string): ProductDetail {
    const summary = cardToSummary(raw, currency, baseUrl);
    const price = summary.price ?? raw.gaPrice ?? undefined;
    const originalPrice = raw.cpriceNoCurrency ?? summary.originalPrice;
    const category = raw.seo_categories?.find((c) => c.catType === "CATEGORY") ?? raw.seo_categories?.[0];
    return {
        ...summary,
        price,
        originalPrice: originalPrice && price && originalPrice > price ? originalPrice : undefined,
        discountPercent: discountOf(price, originalPrice ?? undefined),
        inStock: raw.is_in_stock ?? summary.inStock,
        ean: raw.catalog_number ?? undefined,
        brandId: raw.producerId ?? undefined,
        warranty: raw.warranty ?? undefined,
        category: category ? { id: category.id, name: category.name } : undefined,
        deliveryNote: raw.avail_postfix ?? undefined,
        priceNote: raw.descriptionBeforeDiscount?.replace(/<[^>]+>/g, "").trim() || undefined,
        questionCount: raw.discussionPostCount ?? undefined,
        sold: raw.sales ?? undefined,
        images: (raw.imgs ?? []).map((i) => i.origUrl ?? i.big_url ?? i.url).filter((u): u is string => Boolean(u)),
        params: (raw.parameterGroups ?? []).flatMap((group) =>
            (group.params ?? []).map((param) => ({
                group: group.name,
                name: param.name,
                values: (param.values ?? []).map((v) => v.desc ?? "").filter(Boolean),
            }))
        ),
    };
}

export async function resolveProductId(api: AlzaApi, ref: string): Promise<number> {
    const direct = productIdFromRef(ref);
    if (direct !== undefined) {
        return direct;
    }

    const code = ref.trim();
    const result = await api.search({ term: code, page: 0, sort: "relevance" });
    const match = (result.data2 ?? []).find((card) => card.code.toLowerCase() === code.toLowerCase());
    if (!match) {
        throw new AlzaApiError(`No Alza product has the code ${code}. Pass the numeric id or the product URL.`, 404);
    }

    logger.debug({ code, id: match.id }, "alza code resolved");
    return match.id;
}

export interface SearchOptions {
    term: string;
    sort?: SearchSort;
    page?: number;
    limit?: number;
    brandId?: number;
    minPrice?: number;
    maxPrice?: number;
    inStock?: boolean;
    discounted?: boolean;
    /** Result pages to read at most (capped at MAX_PAGES), however few of their products pass the filters. */
    maxPages?: number;
    /** Matching products of the first page to leave out: the `next.skip` of the answer before. */
    skip?: number;
}

type ListingFilters = Pick<SearchOptions, "minPrice" | "maxPrice" | "inStock" | "discounted">;

/** How many pages a listing reads: the caller's page budget, never more than MAX_PAGES. */
function pageBudget(maxPages: number | undefined): number {
    return Math.min(MAX_PAGES, Math.max(1, maxPages ?? MAX_PAGES));
}

/**
 * The matching products of upstream pages from `startPage`, at most `limit`, and where the next call continues. A
 * page whose matches pass the limit is cut there, and `next` points back into it with the count already returned,
 * so a caller that follows `next` never loses the rest of that page.
 */
async function collectListing(opts: {
    startPage: number;
    limit: number;
    skip?: number;
    maxPages?: number;
    filters: ListingFilters;
    read: (page: number) => Promise<{ items: ProductSummary[]; total?: number; more: boolean }>;
}): Promise<ListingPage & { pagesRead: number }> {
    const items: ProductSummary[] = [];
    const seen = new Set<number>();
    const skip = opts.skip ?? 0;
    let total: number | undefined;
    let page = opts.startPage;
    let pagesRead = 0;
    let next: ListingPage["next"];
    while (pagesRead < pageBudget(opts.maxPages)) {
        const result = await opts.read(page);
        pagesRead++;
        total = result.total ?? total;
        let matched = 0;
        for (const item of result.items) {
            if (!matchesFilters(item, opts.filters) || seen.has(item.id)) {
                continue;
            }

            seen.add(item.id);
            matched++;
            if (page === opts.startPage && matched <= skip) {
                continue;
            }

            if (items.length >= opts.limit) {
                next = { page, skip: matched - 1 };
                break;
            }

            items.push(item);
        }

        if (next || !result.more) {
            break;
        }

        if (items.length >= opts.limit || pagesRead >= pageBudget(opts.maxPages)) {
            next = { page: page + 1, skip: 0 };
            break;
        }

        page++;
    }

    return { total, page, hasMore: next !== undefined, next, items, pagesRead };
}

/** Keyword search over the app's v5 search route. Price, stock and discount filters apply to the fetched pages. */
export async function searchProducts(api: AlzaApi, opts: SearchOptions): Promise<ListingPage> {
    let knownTotal: number | undefined;
    const { pagesRead, ...listing } = await collectListing({
        startPage: opts.page ?? 0,
        limit: opts.limit ?? 20,
        skip: opts.skip,
        maxPages: opts.maxPages,
        filters: opts,
        read: async (page) => {
            const result = await api.search({
                term: opts.term,
                page,
                sort: opts.sort ?? "relevance",
                producerIds: opts.brandId ? [opts.brandId] : undefined,
            });
            const cards = result.data2 ?? [];
            knownTotal = result.totalUnfiltered ?? knownTotal;
            return {
                items: cards.map((card) => cardToSummary(card, api.storefront.currency, api.storefront.baseUrl)),
                total: knownTotal,
                more:
                    cards.length >= SEARCH_PAGE_SIZE - 1 &&
                    (knownTotal === undefined || (page + 1) * SEARCH_PAGE_SIZE < knownTotal),
            };
        },
    });
    logger.debug(
        { term: opts.term, pages: pagesRead, kept: listing.items.length, total: listing.total },
        "alza search"
    );
    return listing;
}

function matchesFilters(item: ProductSummary, opts: ListingFilters) {
    if (opts.minPrice !== undefined && (item.price === undefined || item.price < opts.minPrice)) {
        return false;
    }

    if (opts.maxPrice !== undefined && (item.price === undefined || item.price > opts.maxPrice)) {
        return false;
    }

    if (opts.inStock && item.inStock === false) {
        return false;
    }

    if (opts.discounted && !item.discountPercent) {
        return false;
    }

    return true;
}

export interface CategoryListingOptions {
    categoryId: number;
    /** URL segments after the id that are kept as they are: `y0` is a campaign (Black Friday), see `parseCategoryRef`. */
    suffix?: string;
    /** Read every page (up to CATEGORY_ALL_MAX_PAGES, LISTING_JOBS at once); `limit` and `maxPages` do not apply. */
    all?: boolean;
    page?: number;
    brandId?: number;
    params?: Array<{ paramId: number; valueId: number }>;
    limit?: number;
    minPrice?: number;
    maxPrice?: number;
    inStock?: boolean;
    discounted?: boolean;
    /** Listing pages to read at most (capped at MAX_PAGES), however few of their products pass the filters. */
    maxPages?: number;
    /** Matching products of the first page to leave out: the `next.skip` of the answer before. */
    skip?: number;
}

/** `--campaign y0` or `0` → `y0`; an empty or odd code is refused instead of becoming a URL nobody meant. */
export function campaignSegment(code: string): string {
    const body = code.trim().replace(/^y/i, "");
    if (!/^[a-z0-9]+$/i.test(body)) {
        throw new Error(`Not a campaign code: "${code}" (for example y0)`);
    }

    return `y${body}`;
}

/**
 * Alza's filtered category URL: only the numeric suffix matters (`{id}[-v{brand}][-par{param}-{value}]…[-p{page}]`),
 * the slug is cosmetic. Shape from alza-mcp-community `buildFilteredCategoryUrl` (MIT), paging seen live 2026-11-01.
 */
export function categoryListingPath(
    opts: Pick<CategoryListingOptions, "categoryId" | "brandId" | "params" | "suffix">,
    page: number
) {
    const parts = [String(opts.categoryId)];
    if (opts.suffix) {
        if (!/^[a-z0-9]+(-[a-z0-9]+)*$/i.test(opts.suffix)) {
            throw new Error(`Not a category URL segment: "${opts.suffix}" (letters and digits, joined by "-")`);
        }

        parts.push(opts.suffix);
    }

    if (opts.brandId) {
        parts.push(`v${opts.brandId}`);
    }

    for (const p of opts.params ?? []) {
        parts.push(`par${p.paramId}-${p.valueId}`);
    }

    if (page > 1) {
        parts.push(`p${page}`);
    }

    return `/${parts.join("-")}.htm`;
}

/** Product cards of a server-rendered listing page (a category, or a search the storefront turned into one). */
export function parseListingCards(
    html: string,
    currency: string,
    baseUrl: string
): { items: ProductSummary[]; total?: number; pages: number[] } {
    const { document } = parseHTML(html);
    const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, " ").trim() || undefined;
    const items: ProductSummary[] = [];
    for (const card of document.querySelectorAll(".browsingitem")) {
        const code = card.getAttribute("data-code");
        const id = Number(card.getAttribute("data-id"));
        const nameEl = card.querySelector("a.name");
        const name = text(nameEl);
        if (!code || !id || !name) {
            continue;
        }

        const href = nameEl?.getAttribute("href") ?? `/-d${id}.htm`;
        const price = parsePrice(text(card.querySelector(".ads-pb__price-value")));
        const originalPrice = parsePrice(text(card.querySelector(".ads-pb__original-price")));
        const rating = Number.parseFloat(
            (text(card.querySelector(".star-rating-block__value")) ?? "").replace(",", ".")
        );
        const ratingCount = Number.parseInt(
            (text(card.querySelector(".star-rating-block__count")) ?? "").replace(/\D/g, ""),
            10
        );
        items.push({
            id,
            code,
            name,
            url: href.startsWith("http") ? href : `${baseUrl}${href}`,
            spec: text(card.querySelector(".Description")),
            image: card.querySelector("img")?.getAttribute("src") ?? undefined,
            price,
            originalPrice: originalPrice && price && originalPrice > price ? originalPrice : undefined,
            discountPercent: discountOf(price, originalPrice),
            badge: text(card.querySelector(".ads-pb__header")),
            availability: text(card.querySelector(".avlVal")),
            inStock: (card.getAttribute("class") ?? "").split(/\s+/).includes("canBuy"),
            rating: Number.isFinite(rating) && rating > 0 ? rating : undefined,
            ratingCount: Number.isFinite(ratingCount) && ratingCount > 0 ? ratingCount : undefined,
            currency,
        });
    }

    const pages = new Set<number>();
    for (const a of document.querySelectorAll("a[href]")) {
        const m = /-p(\d+)\.htm/.exec(a.getAttribute("href") ?? "");
        if (m) {
            pages.add(Number(m[1]));
        }
    }

    const countText = text(document.querySelector("#lblNumberItem, .numberItem"));
    const total = countText ? Number.parseInt(countText.replace(/\D/g, ""), 10) || undefined : undefined;
    return { items, total, pages: [...pages].sort((a, b) => a - b) };
}

export interface CategoryRef {
    categoryId: number;
    /** Segments after the id other than the page, as written: `y0`, `v123-par1-2`. */
    suffix?: string;
    page?: number;
}

/**
 * A category id, `18886023-y0`, a path or a full URL (`https://www.alza.cz/vitaminy/black-friday/18886023-y0-p2.htm`):
 * the id, the segments after it (kept, so a campaign filter such as `y0` survives) and the page. Undefined when no
 * numeric id leads the last path segment.
 */
export function parseCategoryRef(ref: string): CategoryRef | undefined {
    let path = ref.trim();
    if (/^https?:\/\//i.test(path)) {
        try {
            path = new URL(path).pathname;
        } catch (error) {
            logger.debug({ error, ref }, "alza category ref is not a URL");
            return undefined;
        }
    }

    const last = path.split(/[?#]/)[0].replace(/\/+$/, "").split("/").pop() ?? "";
    const match = /^(\d+)((?:-[a-z0-9]+)*?)(?:-p(\d+))?(?:\.htm)?$/i.exec(last);
    if (!match) {
        return undefined;
    }

    const suffix = match[2].replace(/^-/, "");
    return {
        categoryId: Number(match[1]),
        suffix: suffix || undefined,
        page: match[3] ? Number(match[3]) : undefined,
    };
}

/**
 * Every page of a category listing from `opts.page` (default 1) on, at most CATEGORY_ALL_MAX_PAGES: the first page read
 * names the last page, the rest are read LISTING_JOBS at once. `next` is the page after the cap, so `--all --page <next>`
 * continues.
 */
async function listCategoryAll(api: AlzaApi, opts: CategoryListingOptions): Promise<ListingPage> {
    const read = async (page: number) => {
        const { html } = await api.html(categoryListingPath(opts, page), { cacheSeconds: ALZA_CACHE_SECONDS.listing });
        return parseListingCards(html, api.storefront.currency, api.storefront.baseUrl);
    };
    const start = Math.max(1, opts.page ?? 1);
    const first = await read(start);
    // Only page 1 is a full page to estimate the page count from; a later start page may be the short last one, so
    // there only the pager's own links count.
    const perPage = Math.max(1, first.items.length);
    const estimate = start === 1 && first.total ? Math.ceil(first.total / perPage) : 1;
    let lastPage = Math.max(start, ...first.pages, estimate);
    const cap = start + CATEGORY_ALL_MAX_PAGES - 1;
    const results = [first];
    let end = start;
    // A pager that names only the next few pages grows the range as those pages are read.
    while (end < Math.min(lastPage, cap)) {
        const from = end + 1;
        end = Math.min(lastPage, cap);
        const pages = Array.from({ length: end - from + 1 }, (_, i) => from + i);
        const batch = await mapPool({ items: pages, jobs: LISTING_JOBS, task: (page) => read(page) });
        results.push(...batch);
        lastPage = Math.max(lastPage, ...batch.flatMap((page) => page.pages));
    }

    const seen = new Set<number>();
    const items = results
        .flatMap((page) => page.items)
        .filter((item) => {
            if (seen.has(item.id) || !matchesFilters(item, opts)) {
                return false;
            }

            seen.add(item.id);
            return true;
        });
    const capped = lastPage > end;
    logger.debug(
        {
            categoryId: opts.categoryId,
            suffix: opts.suffix,
            start,
            pages: results.length,
            lastPage,
            kept: items.length,
        },
        "alza category (all pages)"
    );
    return {
        total: first.total,
        page: start,
        hasMore: capped,
        next: capped ? { page: end + 1, skip: 0 } : undefined,
        items,
    };
}

export async function listCategory(api: AlzaApi, opts: CategoryListingOptions): Promise<ListingPage> {
    if (opts.all) {
        return listCategoryAll(api, opts);
    }

    const { pagesRead, ...listing } = await collectListing({
        startPage: Math.max(1, opts.page ?? 1),
        limit: opts.limit ?? 24,
        skip: opts.skip,
        maxPages: opts.maxPages,
        filters: opts,
        read: async (page) => {
            const { html } = await api.html(categoryListingPath(opts, page), {
                cacheSeconds: ALZA_CACHE_SECONDS.listing,
            });
            const parsed = parseListingCards(html, api.storefront.currency, api.storefront.baseUrl);
            return {
                items: parsed.items,
                total: parsed.total,
                more: parsed.items.length > 0 && parsed.pages.some((p) => p > page),
            };
        },
    });
    logger.debug({ categoryId: opts.categoryId, pages: pagesRead, kept: listing.items.length }, "alza category");
    return listing;
}

export async function getProduct(api: AlzaApi, ref: string): Promise<ProductDetail> {
    const id = await resolveProductId(api, ref);
    const response = await api.product(id);
    if (!response.data) {
        throw new AlzaApiError(`Alza has no product ${id}${response.msg ? `: ${response.msg}` : ""}`, 404);
    }

    return detailToProduct(response.data, api.storefront.currency, api.storefront.baseUrl);
}

/** "Hodnoceno 25.09.2026, varianta X" → { date: "2026-09-25", variant: "X" }. */
export function parseReviewDetail(detail: string | null | undefined): { date?: string; variant?: string } {
    if (!detail) {
        return {};
    }

    const date = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(detail);
    const variant = /,\s*(?:varianta|variant|változat|Variante)\s+(.+)$/i.exec(detail);
    return {
        date: date ? `${date[3]}-${date[2].padStart(2, "0")}-${date[1].padStart(2, "0")}` : undefined,
        variant: variant?.[1]?.trim(),
    };
}

export function toReview(item: ReviewItem): Review {
    const { date, variant } = parseReviewDetail(item.reviewDetail);
    return {
        author: item.name ?? undefined,
        date,
        rating: item.rating,
        text: item.description?.trim() || undefined,
        pros: item.positives ?? [],
        cons: item.negatives ?? [],
        verified: item.verifiedPurchase ?? false,
        likes: item.likeCount ?? 0,
        variant,
        country: /\/country\/([a-z]{2})\.svg/i.exec(item.flagUrl ?? "")?.[1]?.toUpperCase(),
        translated: item.isTranslated ?? false,
        imageCount: item.images?.length ?? 0,
    };
}

export async function getReviews(api: AlzaApi, ref: string, opts: { limit?: number } = {}): Promise<ReviewsResult> {
    const id = await resolveProductId(api, ref);
    const limit = opts.limit ?? 50;
    const reviews: Review[] = [];
    for (
        let offset = 0;
        reviews.length < limit && offset / REVIEWS_PAGE_SIZE < MAX_PAGES;
        offset += REVIEWS_PAGE_SIZE
    ) {
        const page = await api.reviews(id, { limit: REVIEWS_PAGE_SIZE, offset });
        const items = page.items ?? [];
        reviews.push(...items.map(toReview));
        if (items.length < REVIEWS_PAGE_SIZE) {
            break;
        }
    }

    const kept = reviews.slice(0, limit);
    const distribution: ReviewsResult["distribution"] = [0, 0, 0, 0, 0];
    for (const review of reviews) {
        const star = Math.min(5, Math.max(1, Math.round(review.rating)));
        distribution[star - 1]++;
    }

    const average = reviews.length ? reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length : undefined;
    return { productId: id, total: reviews.length, average, distribution, reviews: kept };
}

function toQuestion(raw: DiscussionPostRaw): Question {
    return {
        id: raw.id,
        author: (typeof raw.user === "string" ? raw.user : raw.user?.name) || undefined,
        text: raw.text?.trim() ?? "",
        created: raw.created ? new Date(raw.created * 1000).toISOString() : undefined,
        upVotes: raw.upVotes ?? 0,
        downVotes: raw.downVotes ?? 0,
        answerCount: raw.children_cnt ?? 0,
        answers: [],
    };
}

/** Product questions and Alza's or other buyers' answers. Upstream posts carry the asker's email; it is never read. */
export async function getQuestions(
    api: AlzaApi,
    ref: string,
    opts: { limit?: number; answers?: boolean } = {}
): Promise<QuestionsResult> {
    const id = await resolveProductId(api, ref);
    const limit = opts.limit ?? 25;
    const questions: Question[] = [];
    let total = 0;
    for (
        let pageStart = 0;
        questions.length < limit && pageStart / QUESTIONS_PAGE_SIZE < MAX_PAGES;
        pageStart += QUESTIONS_PAGE_SIZE
    ) {
        const page = await api.discussion(id, { pageStart, pageSize: QUESTIONS_PAGE_SIZE });
        total = page.totalCnt ?? total;
        questions.push(...(page.items ?? []).map(toQuestion));
        if (!page.hasNext) {
            break;
        }
    }

    const kept = questions.slice(0, limit);
    if (opts.answers ?? true) {
        await Promise.all(
            kept
                .filter((q) => q.answerCount > 0)
                .map(async (q) => {
                    const replies = await api.discussion(id, {
                        pageStart: 0,
                        pageSize: QUESTIONS_PAGE_SIZE,
                        parentId: q.id,
                    });
                    q.answers = (replies.items ?? []).map(toQuestion);
                })
        );
    }

    return { productId: id, total: total || questions.length, questions: kept };
}

export async function compareProducts(api: AlzaApi, refs: string[]): Promise<ProductDetail[]> {
    return Promise.all(refs.map((ref) => getProduct(api, ref)));
}

/**
 * Alza's own alternatives for a product. The route answers an empty list for many products; then the best-rated
 * other products of its category stand in, and `source` says which list it is.
 */
export async function getAlternatives(
    api: AlzaApi,
    ref: string,
    opts: { limit?: number } = {}
): Promise<{ source: "alza" | "category"; product: ProductDetail; items: ProductSummary[] }> {
    const product = await getProduct(api, ref);
    const limit = opts.limit ?? 10;
    const response = await api.alternatives(product.id);
    const own = (response.data ?? []).map((card) =>
        cardToSummary(card, api.storefront.currency, api.storefront.baseUrl)
    );
    if (own.length > 0) {
        return { source: "alza", product, items: own.slice(0, limit) };
    }

    if (!product.category) {
        return { source: "alza", product, items: [] };
    }

    const listing = await listCategory(api, { categoryId: product.category.id, limit: 72 });
    const items = listing.items
        .filter((item) => item.id !== product.id)
        .sort(
            (a, b) =>
                (b.rating ?? 0) * Math.log1p(b.ratingCount ?? 0) - (a.rating ?? 0) * Math.log1p(a.ratingCount ?? 0)
        )
        .slice(0, limit);
    return { source: "category", product, items };
}

function nameAndId(action: { webLink?: string | null; href?: string | null; name?: string | null } | null | undefined) {
    const name = action?.name ?? "";
    const idMatch = /\/(\d+)(?:\?|$)/.exec(action?.href ?? "");
    return {
        name,
        id: idMatch ? Number(idMatch[1]) : undefined,
        url: action?.webLink?.replace(/\?.*$/, "") ?? undefined,
    };
}

export async function autocomplete(api: AlzaApi, term: string): Promise<Suggestions> {
    const response = await api.whisper(term);
    return {
        phrases: (response.phrases ?? []).map((p) => p.clickAction?.name ?? "").filter(Boolean),
        products: (response.commodities ?? []).map((c) => nameAndId(c.clickAction)).filter((p) => p.name),
        categories: (response.categories ?? []).map((c) => nameAndId(c.clickAction)).filter((c) => c.name),
        brands: (response.producers ?? [])
            .map((p) => ({
                name: p.clickAction?.name ?? "",
                url: p.clickAction?.webLink?.replace(/\?.*$/, "") ?? undefined,
            }))
            .filter((b) => b.name),
    };
}

export async function getCategoryFilters(api: AlzaApi, categoryId: number): Promise<CategoryFilters> {
    const response = await api.facets(categoryId);
    const value = (v: { v: number; desc?: string | null; cnt?: number | null }) => ({
        id: v.v,
        name: v.desc ?? String(v.v),
        count: v.cnt ?? undefined,
    });
    return {
        categoryId,
        brands: (response.producers ?? []).map(value),
        facets: (response.params ?? []).flatMap((block) =>
            (block.groups ?? []).flatMap((group) =>
                (group.params ?? []).map((param) => ({
                    group: group.name,
                    paramId: param.tId,
                    name: param.name,
                    kind: param.renderType ?? undefined,
                    values: (param.values ?? []).map(value),
                }))
            )
        ),
        priceSteps: (response.prices ?? []).map((p) => p.k),
    };
}

export async function getCategory(api: AlzaApi, categoryId: number): Promise<CategoryInfo> {
    const response = await api.category(categoryId);
    return {
        id: categoryId,
        name: response.cat_name ?? undefined,
        url: `${api.storefront.baseUrl}/${categoryId}.htm`,
        breadcrumbs: (response.breadcrumbs ?? []).map((b) => b.category?.name ?? "").filter(Boolean),
        children: (response.data ?? [])
            .filter((c) => c.name)
            .map((c) => ({ id: c.id || undefined, name: c.name ?? "", url: c.self?.webLink ?? undefined })),
    };
}

export async function productsByEan(
    api: AlzaApi,
    eans: string[]
): Promise<Array<{ ean: string; product?: ProductDetail }>> {
    return Promise.all(
        eans.map(async (ean) => {
            const response = await api.productByEan(ean);
            const product = response.data
                ? detailToProduct(response.data, api.storefront.currency, api.storefront.baseUrl)
                : undefined;
            return { ean, product };
        })
    );
}

export interface DealsOptions {
    term?: string;
    categoryId?: number;
    minDiscount?: number;
    limit?: number;
    pages?: number;
}

/**
 * Discounted products of a search or a category, the biggest discount first. `pages` is the page budget: exactly that
 * many result pages are read (fewer when the listing ends), however sparse the discounts are.
 */
export async function getDeals(api: AlzaApi, opts: DealsOptions): Promise<ListingPage> {
    const scan = { limit: Number.POSITIVE_INFINITY, maxPages: opts.pages ?? 4, discounted: true };
    let listing: ListingPage;
    if (opts.categoryId) {
        listing = await listCategory(api, { categoryId: opts.categoryId, ...scan });
    } else if (opts.term) {
        listing = await searchProducts(api, { term: opts.term, ...scan });
    } else {
        throw new AlzaApiError("Deals need a search term or a category id.", 400);
    }

    const items = listing.items
        .filter((item) => (item.discountPercent ?? 0) >= (opts.minDiscount ?? 1))
        .sort((a, b) => (b.discountPercent ?? 0) - (a.discountPercent ?? 0))
        .slice(0, opts.limit ?? 30);
    return { ...listing, items };
}
