import { mapPool } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import {
    type AccountContext,
    listArchivedOrders,
    type OrderSummary,
    showOrder,
    trustedContinuation,
    userId,
} from "./account";
import { purchasedPageSchema } from "./account-schemas";
import { ALZA_CACHE_SECONDS } from "./requests";

/** The purchased-goods route answers at most 50 a page; 100 answers HTTP 500 (seen live 2026-11-29). */
const PURCHASED_PAGE_SIZE = 50;
const PURCHASED_MAX_PAGES = 40;
/** Order details read at once by `withOrders`. */
const ORDER_DETAIL_JOBS = 2;

export interface PurchasedRaw {
    name?: string;
    url?: string;
    /** From the order link: "Objednávka 183 110 363" is one order, "4 objednávky" four. */
    orderCount: number;
    /** The order id when the link names one order. */
    orderId?: string;
}

export interface PurchasedGoods {
    name?: string;
    url?: string;
    /** How many orders held it, as Alza counts them. */
    orders: number;
    /**
     * The archived orders that held it, newest first (active orders are not read). An order that the product's own
     * link names and the archive does not hold comes last.
     */
    orderIds: string[];
    /** Pieces over those orders. */
    pieces?: number;
    /** Creation time of the newest of those orders. */
    lastOrdered?: string;
    /** The line price in the newest order whose detail was read (`withOrders`): "639 Kč". */
    lastPrice?: string;
}

export interface PurchasedResult {
    items: PurchasedGoods[];
    /** The count Alza reports for the whole list. */
    size?: number;
    /** Order details read for prices (0 without `withOrders`). */
    orderDetails: number;
    /**
     * False where a page limit (or a paging link that left the list) stopped a read: `list` the purchased goods
     * themselves (products are missing), `archive` the order archive they are joined with (pieces, dates and prices
     * can be missing).
     */
    complete: { list: boolean; archive: boolean };
}

/** "4 objednávky" → 4, "Objednávka 183 110 363" → 1, anything else → 1. */
export function orderCountOf(label: string | undefined): number {
    const many = /^(\d+)\s/.exec(label?.trim() ?? "");
    return many ? Number(many[1]) : 1;
}

/** The order id of an order-detail link (`…/v1/orders/183110363/?…` or `order-details-183110363.htm`). */
export function orderIdOfLink(link: string | undefined): string | undefined {
    return link ? /(?:\/orders\/|order-details-)(\d{6,})/.exec(link)?.[1] : undefined;
}

/** A product URL without query, fragment and case, so the purchased list and the orders name one product alike. */
export function productKey(url: string | undefined): string | undefined {
    return url ? url.split(/[?#]/)[0].toLowerCase() : undefined;
}

export function parsePurchasedPage(raw: unknown): { items: PurchasedRaw[]; next?: string; size?: number } {
    const page = purchasedPageSchema.parse(raw);
    const items = (page.value ?? []).map((value) => {
        const orderCount = orderCountOf(value.onOrderDetailClick?.name ?? undefined);
        return {
            name: value.commodityName ?? undefined,
            url: value.commodityUrl ?? undefined,
            orderCount,
            orderId:
                orderCount === 1
                    ? orderIdOfLink(value.onOrderDetailClick?.href ?? value.onOrderDetailClick?.webLink ?? undefined)
                    : undefined,
        };
    });
    return { items, next: page.paging?.next?.href ?? undefined, size: page.paging?.size ?? undefined };
}

/**
 * Each purchased product with the archived orders that held it (newest first), its pieces and last order date, and
 * the line price of the newest order whose detail is in `details`.
 */
export function joinPurchased(
    items: PurchasedRaw[],
    archive: OrderSummary[],
    details: Map<string, OrderSummary> = new Map()
): PurchasedGoods[] {
    // Product key, then order id (newest order first, as inserted), then that order's pieces of the product.
    const byProduct = new Map<string, Map<string, { order: OrderSummary; count?: number }>>();
    const newestFirst = [...archive].sort((a, b) => (b.created ?? "").localeCompare(a.created ?? ""));
    for (const order of newestFirst) {
        for (const line of order.items ?? []) {
            const key = productKey(line.url);
            if (!key) {
                continue;
            }

            const orders = byProduct.get(key) ?? new Map<string, { order: OrderSummary; count?: number }>();
            const known = orders.get(order.id);
            if (!known) {
                orders.set(order.id, { order, count: line.count });
            } else if (line.count !== undefined) {
                // One product on several lines of one order (split into parts): every line's pieces count.
                known.count = (known.count ?? 0) + line.count;
            }

            byProduct.set(key, orders);
        }
    }

    return items.map((item) => {
        const key = productKey(item.url);
        const held = key ? [...(byProduct.get(key)?.values() ?? [])] : [];
        const orderIds = held.map((h) => h.order.id);
        if (item.orderId && !orderIds.includes(item.orderId)) {
            orderIds.push(item.orderId);
        }

        const pieces = held.reduce((sum, h) => sum + (h.count ?? 0), 0);
        const lastPrice = orderIds
            .map(
                (id) =>
                    details
                        .get(id)
                        ?.items?.find(
                            (line) => key !== undefined && productKey(line.url) === key && line.price !== undefined
                        )?.price
            )
            .find((price) => price !== undefined);
        return {
            name: item.name,
            url: item.url,
            orders: Math.max(item.orderCount, orderIds.length),
            orderIds,
            pieces: pieces || undefined,
            lastOrdered: held[0]?.order.created,
            lastPrice,
        };
    });
}

/**
 * The signed-in account's purchased goods: the list (one request per 50) joined with the order archive (one request
 * per 100 orders), both cached for an hour. `withOrders` also reads each order's detail for the prices, two at once;
 * an archived order's detail is cached for good, so only new orders cost a request on the next run.
 */
export async function listPurchased(
    ctx: AccountContext,
    opts: { withOrders?: boolean } = {}
): Promise<PurchasedResult> {
    const uid = await userId(ctx);
    const raw: PurchasedRaw[] = [];
    const listPath = `/api/users/${uid}/v2/commodities/purchased`;
    let url: string | undefined = `${listPath}?limit=${PURCHASED_PAGE_SIZE}&offset=0&productFilterType=1`;
    let stoppedAtLink = false;
    const visited = new Set<string>();
    let size: number | undefined;
    let pages = 0;
    while (url && pages < PURCHASED_MAX_PAGES && !visited.has(url)) {
        visited.add(url);
        const page = parsePurchasedPage(
            await ctx.api.json(purchasedPageSchema, url, { withToken: true, cacheSeconds: ALZA_CACHE_SECONDS.account })
        );
        pages++;
        raw.push(...page.items);
        size = page.size ?? size;
        // An empty page with a link still links on while Alza's count says products are missing; the visited set and
        // the page budget bound the loop.
        const linksOn = page.items.length > 0 || (size !== undefined && raw.length < size);
        url = linksOn ? trustedContinuation(ctx.api.storefront.baseUrl, page.next, listPath) : undefined;
        stoppedAtLink = page.next !== undefined && url === undefined;
    }

    const listComplete = url === undefined && !stoppedAtLink;

    const archive = await listArchivedOrders(ctx, {
        all: true,
        hideCancelled: true,
        cacheSeconds: ALZA_CACHE_SECONDS.account,
    });
    const details = new Map<string, OrderSummary>();
    if (opts.withOrders) {
        const archived = new Set(archive.orders.map((order) => order.id));
        const wanted = [...new Set(joinPurchased(raw, archive.orders).flatMap((item) => item.orderIds))];
        const read = await mapPool({
            items: wanted,
            jobs: ORDER_DETAIL_JOBS,
            task: (id) => showOrder(ctx, id, { archived: archived.has(id) }),
        });
        for (const { order } of read) {
            details.set(order.id, order);
        }
    }

    logger.debug(
        { pages, items: raw.length, size, archived: archive.orders.length, details: details.size },
        "alza purchased goods"
    );
    return {
        items: joinPurchased(raw, archive.orders, details),
        size,
        orderDetails: details.size,
        complete: { list: listComplete, archive: !archive.hasMore },
    };
}

export function purchasedMarkdown(result: PurchasedResult): string {
    const gaps = [
        result.complete.list ? undefined : "the purchased list stopped at its page limit, so some products are missing",
        result.complete.archive
            ? undefined
            : "the order archive stopped at its page limit, so pieces, dates and prices can be missing",
    ].filter(Boolean);
    const gapLine = gaps.length ? `_Incomplete: ${gaps.join("; ")}._` : undefined;
    if (result.items.length === 0) {
        return gapLine ? `No purchased goods read. ${gapLine}` : "No purchased goods.";
    }

    const lines = result.items.map((item) => {
        const bits = [
            item.lastOrdered?.slice(0, 10),
            item.orders > 1 ? `${item.orders} orders` : undefined,
            item.lastPrice,
        ].filter(Boolean);
        return `- ${item.name ?? item.url ?? "?"}${bits.length ? ` · ${bits.join(" · ")}` : ""}`;
    });
    return [
        `**${result.items.length} purchased products**${result.size ? ` (Alza counts ${result.size})` : ""}`,
        ...(gapLine ? [gapLine] : []),
        ...lines,
    ].join("\n");
}
