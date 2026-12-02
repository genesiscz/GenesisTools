import { logger } from "@genesiscz/utils/logger";
import { HeurekaBrowserError } from "./browser";
import type { HeurekaClient } from "./heureka";
import { priceStats } from "./stats";
import type { ProductHistory } from "./types";

export interface HistoryFailure {
    input: string;
    error: string;
}

/**
 * The price history of each input (a query or a product URL), one after another in the client's one tab. A query
 * goes through search first (cached 30 days); the chart needs only the two slugs, so no product page is loaded. A
 * failed input is reported and the rest still run.
 */
export async function productHistories(
    client: HeurekaClient,
    opts: { inputs: string[]; agoDays: number; now?: Date }
): Promise<{ products: ProductHistory[]; failures: HistoryFailure[]; browserFailure?: HeurekaBrowserError }> {
    const products: ProductHistory[] = [];
    const failures: HistoryFailure[] = [];
    let browserFailure: HeurekaBrowserError | undefined;
    for (const input of opts.inputs) {
        try {
            const ref = await client.resolve(input);
            const chart = await client.priceChart(ref);
            products.push({
                input,
                url: ref.url,
                categorySlug: ref.categorySlug,
                productSlug: ref.productSlug,
                name: chart.name ?? ref.name,
                stats: priceStats(chart, { agoDays: opts.agoDays, now: opts.now ?? new Date() }),
                points: chart.points.length,
                firstDate: chart.points[0]?.date,
            });
        } catch (error) {
            logger.warn({ error, input }, "heureka history failed for one product");
            failures.push({ input, error: error instanceof Error ? error.message : String(error) });
            if (error instanceof HeurekaBrowserError) {
                browserFailure ??= error;
            }
        }
    }

    return { products, failures, browserFailure };
}
