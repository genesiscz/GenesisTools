import { RequestCache } from "@genesiscz/utils/storage/request-cache";

/**
 * Every Alza request of this process goes through this one counter and disk cache
 * (`~/.genesis-tools/alza/cache/http/`): `-v` prints the count at the end of a run, and `--no-cache` turns the reads
 * off. Each impersonated request costs seconds and Alza notices volume, so a repeated run should cost nothing.
 */
export const alzaRequests = new RequestCache("alza");

/** How long each kind of Alza answer stays fresh, in seconds. Personal answers (basket, active orders) are never cached. */
export const ALZA_CACHE_SECONDS = {
    /** Search pages and category listings move with prices and stock. */
    listing: 3600,
    /** Product detail, reviews, questions, facets. */
    product: 6 * 3600,
    /** The purchased-goods list and the order archive: they change only when an order is archived. */
    account: 3600,
} as const;
