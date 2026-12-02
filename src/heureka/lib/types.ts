/** A Heureka product page: `https://<categorySlug>.heureka.cz/<productSlug>/`. */
export interface ProductRef {
    url: string;
    categorySlug: string;
    productSlug: string;
}

export interface SearchResult extends ProductRef {
    name: string;
    /** The category name the card shows ("Televize"). */
    category?: string;
    /** Lowest and highest offer in CZK ("33 938 – 60 279 Kč"); equal when the card shows one price. */
    priceMin?: number;
    priceMax?: number;
    /** "v 15 obchodech". */
    shops?: number;
    /** Customer rating in percent ("99 %"). */
    ratingPercent?: number;
    reviews?: number;
}

/** One weekly point of Heureka's price chart, prices in CZK. */
export interface PricePoint {
    date: string;
    priceMin: number;
    priceAvg?: number;
}

export interface PriceChart {
    localId?: string;
    name?: string;
    /** The lowest offer today. */
    minPrice?: number;
    points: PricePoint[];
}

export type Verdict = "good" | "typical" | "high";

export interface PriceStats {
    /** The lowest offer today (the chart's `minPrice`); absent when no shop offers it today, never an older point. */
    now?: number;
    /** The newest point at or before `days` days ago. */
    ago: { days: number; date?: string; price?: number };
    /** Lowest point of the last 90 days, today's offer included. */
    min90?: number;
    /** Mean of the weekly lowest prices of the last 90 days. */
    avg90?: number;
    allTimeLow?: { price: number; date: string };
    verdict?: Verdict;
    /** The rule that gave the verdict, in words. */
    reason?: string;
}

export interface ProductHistory extends ProductRef {
    /** What was asked: a query or a URL. */
    input: string;
    name?: string;
    stats: PriceStats;
    points: number;
    firstDate?: string;
}
