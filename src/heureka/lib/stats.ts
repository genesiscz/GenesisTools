import type { PriceChart, PricePoint, PriceStats } from "./types";

const DAY_MS = 24 * 3600 * 1000;
/** Heureka's own "Dobrý čas na nákup" box reads the last 90 days. */
export const WINDOW_DAYS = 90;
/** Today's price counts as the 90-day low when it is within 1% of it. */
const LOW_TOLERANCE = 1.01;
/** Today's price is high when it is 5% or more above the 90-day average. */
const HIGH_FACTOR = 1.05;

function dayOf(date: string): number {
    return Date.parse(`${date.slice(0, 10)}T00:00:00Z`);
}

function round(value: number): number {
    return Math.round(value * 100) / 100;
}

/**
 * Today's price against the weekly chart: the price `agoDays` ago (the newest point at or before that day), the
 * 90-day low (today included) and average of the weekly lows, the all-time low with its date, and a verdict:
 * `good` at or within 1% of the 90-day low, `high` at 5% or more above the 90-day average, else `typical`. With no
 * positive offer today, `now` and the verdict stay absent.
 */
export function priceStats(chart: PriceChart, opts: { agoDays: number; now: Date }): PriceStats {
    const today = Date.UTC(opts.now.getUTCFullYear(), opts.now.getUTCMonth(), opts.now.getUTCDate());
    // A point counts only with a positive price and a real date no later than today.
    const points = [...chart.points]
        .filter(
            (point: PricePoint) =>
                Number.isFinite(point.priceMin) &&
                point.priceMin > 0 &&
                Number.isFinite(dayOf(point.date)) &&
                dayOf(point.date) <= today
        )
        .sort((a, b) => a.date.localeCompare(b.date));
    // Only a positive offer Heureka lists today is "now": an older chart point would pass for a price you can pay today.
    const now =
        typeof chart.minPrice === "number" && Number.isFinite(chart.minPrice) && chart.minPrice > 0
            ? chart.minPrice
            : undefined;

    const agoDay = today - opts.agoDays * DAY_MS;
    const agoPoint = points.filter((point) => dayOf(point.date) <= agoDay).at(-1);

    const windowStart = today - WINDOW_DAYS * DAY_MS;
    const window = points.filter((point) => dayOf(point.date) >= windowStart);
    const windowPrices = window.map((point) => point.priceMin);
    const min90Candidates = now === undefined ? windowPrices : [...windowPrices, now];
    const min90 = min90Candidates.length ? Math.min(...min90Candidates) : undefined;
    const avg90 = windowPrices.length
        ? round(windowPrices.reduce((sum, price) => sum + price, 0) / windowPrices.length)
        : undefined;

    let allTimeLow: PriceStats["allTimeLow"];
    for (const point of points) {
        if (!allTimeLow || point.priceMin < allTimeLow.price) {
            allTimeLow = { price: point.priceMin, date: point.date };
        }
    }

    if (now !== undefined && (!allTimeLow || now < allTimeLow.price)) {
        allTimeLow = { price: now, date: new Date(today).toISOString().slice(0, 10) };
    }

    const stats: PriceStats = {
        now,
        ago: { days: opts.agoDays, date: agoPoint?.date, price: agoPoint?.priceMin },
        min90,
        avg90,
        allTimeLow,
    };
    if (now === undefined || min90 === undefined || avg90 === undefined) {
        return stats;
    }

    if (now <= min90 * LOW_TOLERANCE) {
        return { ...stats, verdict: "good", reason: "at the lowest price of the last 90 days" };
    }

    if (now >= avg90 * HIGH_FACTOR) {
        const above = Math.round((now / avg90 - 1) * 100);
        return { ...stats, verdict: "high", reason: `${above}% above the 90-day average` };
    }

    return { ...stats, verdict: "typical", reason: "above the 90-day low, less than 5% above the 90-day average" };
}
