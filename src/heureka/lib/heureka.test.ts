import { describe, expect, spyOn, test } from "bun:test";
import { RequestCache } from "@genesiscz/utils/storage/request-cache";
import { heurekaFetchSource } from "./browser";
import { HeurekaClient } from "./heureka";
import { looksLikeUrl, parseProductUrl } from "./product-url";
import { matchScore, parsePriceRange, parseSearchHtml, rankByQuery } from "./search";
import { priceStats } from "./stats";
import type { PriceChart } from "./types";

describe("product URLs", () => {
    test("the subdomain is the category slug, the path segment the product slug", () => {
        expect(parseProductUrl("https://televize.heureka.cz/lg-oled65c64la_2/")).toEqual({
            url: "https://televize.heureka.cz/lg-oled65c64la_2/",
            categorySlug: "televize",
            productSlug: "lg-oled65c64la_2",
        });
        expect(parseProductUrl("https://ip-kamery.heureka.cz/cam-x?utm=1")?.productSlug).toBe("cam-x");
    });

    test("service hosts, deeper paths and other sites are not products", () => {
        expect(parseProductUrl("https://www.heureka.cz/zbozi/")).toBeUndefined();
        expect(parseProductUrl("https://ucet.heureka.cz/settings/")).toBeUndefined();
        expect(parseProductUrl("https://televize.heureka.cz/")).toBeUndefined();
        expect(parseProductUrl("https://televize.heureka.cz/a/b/")).toBeUndefined();
        expect(parseProductUrl("https://example.com/x/")).toBeUndefined();
        expect(looksLikeUrl("https://televize.heureka.cz/x/")).toBe(true);
        expect(looksLikeUrl("LG OLED65")).toBe(false);
    });
});

describe("search page", () => {
    const card = (opts: { slug: string; name: string; price: string; shops: number; rating?: string }) => `
        <li class="c-product-list__item o-grid__item"><section class="Product-module_c-product__1-0-0__abc">
            <a class="Product-module_c-product__link__1-0-0__x" href="https://televize.heureka.cz/${opts.slug}/"><img alt=""></a>
            <a class="Product-module_c-product__link__1-0-0__x" href="https://televize.heureka.cz/${opts.slug}/">${opts.name}</a>
            <a class="Product-module_c-product__link__1-0-0__x" href="https://televize.heureka.cz/">Televize</a>
            ${opts.rating ? `<span class="Rating-module_c-rating-widget__value__1-0-0__r">${opts.rating}</span><span>12 recenzí</span>` : ""}
            <div class="Product-module_c-product__price__layout__1-0-0__l"><div class="Product-module_c-product__price__1-0-0__p">${opts.price}</div></div>
            <a class="c-product__shops" href="https://televize.heureka.cz/${opts.slug}/">v ${opts.shops} obchodech</a>
        </section></li>`;
    const html = `<ul>
        ${card({ slug: "acme-tv-55", name: "Acme TV 55", price: "9 990 Kč", shops: 3 })}
        ${card({ slug: "acme-tv-65x_2", name: "Acme TV 65X", price: "33 938 – 60 279 Kč", shops: 15, rating: "96 %" })}
        <li class="c-product-list__item"><a href="https://www.heureka.cz/akce/">Akce</a></li>
    </ul>`;

    test("reads name, slugs, price range, shops and rating; skips a card without a product link", () => {
        const results = parseSearchHtml(html);
        expect(results).toHaveLength(2);
        expect(results[1]).toEqual({
            url: "https://televize.heureka.cz/acme-tv-65x_2/",
            categorySlug: "televize",
            productSlug: "acme-tv-65x_2",
            name: "Acme TV 65X",
            category: "Televize",
            priceMin: 33938,
            priceMax: 60279,
            shops: 15,
            ratingPercent: 96,
            reviews: 12,
        });
        expect(results[0]).toMatchObject({ priceMin: 9990, priceMax: 9990, ratingPercent: undefined });
    });

    test("ranking puts the name that matches the query first, whatever the page order", () => {
        expect(rankByQuery("Acme TV 65X", parseSearchHtml(html))[0]?.productSlug).toBe("acme-tv-65x_2");
        expect(matchScore("tapo p110m", "TP-Link Tapo P110M")).toBeGreaterThan(matchScore("tapo p110m", "Tapo C110"));
        const variant = matchScore("tapo p110m", "Tapo P110M V2");
        expect(matchScore("tapo p110m", "Tapo P110M")).toBeGreaterThan(variant);
        expect(matchScore("tapo p110m", "TP-Link Tapo P110M")).toBeGreaterThan(variant);
    });

    test("price ranges", () => {
        expect(parsePriceRange("359 – 500 Kč")).toEqual([359, 500]);
        expect(parsePriceRange("1\u00a0299 Kč")).toEqual([1299, 1299]);
        expect(parsePriceRange("")).toEqual([]);
    });
});

describe("price stats", () => {
    const chart = (minPrice: number): PriceChart => ({
        minPrice,
        points: [
            { date: "2026-03-01", priceMin: 900 },
            { date: "2026-08-30", priceMin: 1200 },
            { date: "2026-09-27", priceMin: 1100 },
            { date: "2026-10-25", priceMin: 1000 },
            { date: "2026-11-22", priceMin: 1050 },
        ],
    });
    const now = new Date("2026-11-29T12:00:00Z");

    test("the price N days ago is the newest point at or before that day; 90-day window and all-time low", () => {
        const stats = priceStats(chart(1000), { agoDays: 60, now });
        expect(stats.ago).toEqual({ days: 60, date: "2026-09-27", price: 1100 });
        expect(stats.min90).toBe(1000);
        expect(stats.avg90).toBe(1050);
        expect(stats.allTimeLow).toEqual({ price: 900, date: "2026-03-01" });
        expect(stats.verdict).toBe("good");
    });

    test("verdicts: high at 5% over the 90-day average, typical between", () => {
        expect(priceStats(chart(1103), { agoDays: 60, now }).verdict).toBe("high");
        expect(priceStats(chart(1060), { agoDays: 60, now }).verdict).toBe("typical");
    });

    test("today below every point is the new all-time low, dated today", () => {
        expect(priceStats(chart(800), { agoDays: 60, now }).allTimeLow).toEqual({ price: 800, date: "2026-11-29" });
    });

    test("no offer today leaves now and the verdict absent, whatever the newest point says", () => {
        const stats = priceStats({ ...chart(1000), minPrice: undefined }, { agoDays: 60, now });
        expect(stats.now).toBeUndefined();
        expect(stats.verdict).toBeUndefined();
        expect(priceStats(chart(0), { agoDays: 60, now }).now).toBeUndefined();
    });

    test("a point after today or with no real date is left out", () => {
        const base = chart(1000);
        const stats = priceStats(
            {
                ...base,
                points: [...base.points, { date: "2026-12-20", priceMin: 500 }, { date: "not a date", priceMin: 400 }],
            },
            { agoDays: 60, now }
        );
        expect(stats.min90).toBe(1000);
        expect(stats.allTimeLow).toEqual({ price: 900, date: "2026-03-01" });
    });

    test("an empty chart gives no verdict", () => {
        expect(priceStats({ points: [] }, { agoDays: 60, now })).toEqual({
            now: undefined,
            ago: { days: 60, date: undefined, price: undefined },
            min90: undefined,
            avg90: undefined,
            allTimeLow: undefined,
        });
    });
});

test("a product a query resolved to under an older parser is resolved again", async () => {
    const requests = new RequestCache("heureka-test", `resolve-${Date.now()}`);
    const stale = { url: "https://a.heureka.cz/old/", categorySlug: "a", productSlug: "old" };
    await requests.get({ key: "resolve mixer", maxAgeSeconds: 600, derived: true, fetch: async () => stale });
    const client = new HeurekaClient({ requests });
    spyOn(client, "search").mockResolvedValue([
        { name: "Mixer", url: "https://a.heureka.cz/new/", categorySlug: "a", productSlug: "new" },
    ]);

    expect((await client.resolve("mixer")).url).toBe("https://a.heureka.cz/new/");
});

test("the in-tab request sends nothing once the tab left www.heureka.cz", async () => {
    const sent: string[] = [];
    const source = heurekaFetchSource("https://www.heureka.cz/api/x", { method: "POST", body: "secret" });
    const run = new Function("location", "fetch", `return (${source})()`);
    const fetchSpy = async (url: string) => {
        sent.push(url);
        return { status: 200, text: async () => "ok" };
    };

    await expect(run({ origin: "https://evil.example" }, fetchSpy)).rejects.toThrow("left www.heureka.cz");
    expect(sent).toEqual([]);
    expect(await run({ origin: "https://www.heureka.cz" }, fetchSpy)).toEqual({ status: 200, text: "ok" });
});
