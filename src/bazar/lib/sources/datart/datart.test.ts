import { describe, expect, test } from "bun:test";
import { runRead } from "@app/bazar/lib/pipeline/run-read";
import { testContext } from "@app/bazar/lib/pipeline/test-context";
import { datart } from "@app/bazar/lib/sources/datart";
import { datartAvailability, datartCondition, datartUrl } from "@app/bazar/lib/sources/datart/normalize";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => Bun.file(new URL(name, FIXTURES)).text();
const PRO_URL = "https://www.datart.cz/herni-konzole-playstation-5-pro.html";
const PS5_URL = "https://www.datart.cz/herni-konzole-playstation-5.html";

function categoryHtml(input: { ids: string[]; count?: number }): string {
    const count =
        input.count === undefined ? "" : `<span class="count"><strong>${input.count}</strong> produktů</span>`;
    const tiles = input.ids.map(
        (id) =>
            `<div class="product-box" data-gtm-data-product='{ "item_id": "${id}", "item_name": "${id}", "price": 100 }'><a href="/${id}.html">${id}</a></div>`
    );
    return `<html><body>${count}${tiles.join("\n")}</body></html>`;
}

const ids = (from: number, count: number) => Array.from({ length: count }, (_, index) => `P${from + index}`);

async function categoryContext(overrides: Record<string, string | null> = {}) {
    const pages: Record<string, string | null> = {
        [PRO_URL]: await fixture("category-pro.html"),
        [PS5_URL]: await fixture("category-ps5.html"),
        ...overrides,
    };

    return testContext({
        source: "datart",
        responder: (url) => {
            const body = pages[url.href];
            return body === null || body === undefined ? null : { body };
        },
    });
}

describe("datart gtm route", () => {
    test("reads both default category pages, decodes the tiles, dedupes by item_id and is complete", async () => {
        const ctx = await categoryContext();
        const result = await runRead(
            { source: datart, query: {}, options: undefined, route: "gtm", depth: "full" },
            ctx
        );

        expect(ctx.urls).toEqual([PRO_URL, PS5_URL]);
        expect(result).toMatchObject({ status: "ok", complete: true });

        const ids = result.listings.map((listing) => listing.sourceId);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toContain("SONPS5PRO");

        const pro = result.listings.find((listing) => listing.sourceId === "SONPS5PRO");
        expect(pro).toMatchObject({
            title: "Herní konzole Sony PlayStation 5 Pro (PS711000050719) bílá",
            price: { kind: "exact", czk: 35_990 },
            availability: "out_of_stock",
            condition: "new",
            seller: { key: null, kind: "shop" },
            attributes: { sku: "SONPS5PRO", stockDetail: "Není skladem", brand: "Sony" },
        });
        // SONPS5PRO is on both pages; the PRO page is read first, so its tile supplies the link and the image.
        expect(pro?.url).toBe("https://www.datart.cz/herni-konzole-sony-playstation-5-pro-ps711000050719-bila");
        expect(pro?.imageUrl).toBe("https://image.datart.cz/foto/250/8/0/4/product_6636408.jpg");
        expect(result.listings.some((listing) => listing.availability === "in_stock")).toBe(true);
    });

    test("a full page (22 products) is followed to ?page=2, and the walk is complete when it reaches the count", async () => {
        const ctx = await categoryContext({
            [PRO_URL]: categoryHtml({ ids: ids(0, 22), count: 25 }),
            [`${PRO_URL}?page=2`]: categoryHtml({ ids: ids(22, 3), count: 25 }),
        });
        const result = await runRead(
            { source: datart, query: {}, options: undefined, route: "gtm", depth: "full" },
            ctx
        );

        expect(ctx.urls).toEqual([PRO_URL, `${PRO_URL}?page=2`, PS5_URL]);
        expect(result).toMatchObject({ status: "ok", complete: true });
        expect(result.listings.filter((listing) => listing.sourceId.startsWith("P"))).toHaveLength(25);
    });

    test("a next page that repeats page 1, or a walk of several pages with no count, is partial", async () => {
        const repeated = await categoryContext({
            [PRO_URL]: categoryHtml({ ids: ids(0, 22), count: 25 }),
            [`${PRO_URL}?page=2`]: categoryHtml({ ids: ids(0, 22), count: 25 }),
        });
        const uncounted = await categoryContext({
            [PRO_URL]: categoryHtml({ ids: ids(0, 22) }),
            [`${PRO_URL}?page=2`]: categoryHtml({ ids: ids(22, 3) }),
        });
        const read = (ctx: Awaited<ReturnType<typeof categoryContext>>) =>
            runRead({ source: datart, query: {}, options: undefined, route: "gtm", depth: "full" }, ctx);

        expect(await read(repeated)).toMatchObject({ status: "partial", complete: false });
        expect(await read(uncounted)).toMatchObject({ status: "partial", complete: false });
    });

    test("an empty page 2 without a product count, or a count that changes between pages, is partial", async () => {
        const emptyNext = await categoryContext({
            [PRO_URL]: categoryHtml({ ids: ids(0, 22) }),
            [`${PRO_URL}?page=2`]: categoryHtml({ ids: [] }),
        });
        const moved = await categoryContext({
            [PRO_URL]: categoryHtml({ ids: ids(0, 22), count: 25 }),
            [`${PRO_URL}?page=2`]: categoryHtml({ ids: ids(22, 3), count: 30 }),
        });
        const countedEmptyNext = await categoryContext({
            [PRO_URL]: categoryHtml({ ids: ids(0, 22), count: 22 }),
            [`${PRO_URL}?page=2`]: categoryHtml({ ids: [], count: 22 }),
        });
        const read = (ctx: Awaited<ReturnType<typeof categoryContext>>) =>
            runRead({ source: datart, query: {}, options: undefined, route: "gtm", depth: "full" }, ctx);

        expect(await read(emptyNext)).toMatchObject({ status: "partial", complete: false });
        expect(await read(moved)).toMatchObject({ status: "partial", complete: false });
        expect(await read(countedEmptyNext)).toMatchObject({ status: "ok", complete: true });
    });

    test("one refused tile among many tiles of one product is a small share, not a schema change", async () => {
        const tiles = categoryHtml({ ids: Array.from({ length: 10 }, () => "P1"), count: 1 });
        const ctx = await categoryContext({
            [PRO_URL]: tiles.replace("</body>", `<div data-gtm-data-product='{ not json'></div></body>`),
        });
        const result = await runRead(
            { source: datart, query: {}, options: undefined, route: "gtm", depth: "full" },
            ctx
        );

        expect(result).toMatchObject({ status: "ok", complete: true, coverage: { skipped: { attr_json: 1 } } });
        expect(result.listings.map((listing) => listing.sourceId)).toContain("P1");
    });

    test("a refused tile with a readable id is named on the complete read", async () => {
        const tiles = categoryHtml({ ids: ids(0, 10), count: 10 });
        const ctx = await categoryContext({
            [PRO_URL]: tiles.replace("</body>", `<div data-gtm-data-product='{ "item_id": "BROKEN", '></div></body>`),
        });
        const result = await runRead(
            { source: datart, query: {}, options: undefined, route: "gtm", depth: "full" },
            ctx
        );

        expect(result).toMatchObject({ status: "ok", complete: true, refusedIds: ["BROKEN"] });
    });

    test("a category page without tiles makes the read partial", async () => {
        const ctx = await categoryContext({ [PS5_URL]: "<html><body>nothing here</body></html>" });
        const result = await runRead(
            { source: datart, query: {}, options: undefined, route: "gtm", depth: "full" },
            ctx
        );

        expect(result).toMatchObject({ status: "partial", complete: false });
    });

    test("a page that fails to load fails the whole read", async () => {
        const ctx = await categoryContext({ [PS5_URL]: null });
        const result = await runRead(
            { source: datart, query: {}, options: undefined, route: "gtm", depth: "full" },
            ctx
        );

        expect(result).toMatchObject({ status: "failed", complete: false, listings: [] });
    });

    test("availability strings map to their states", () => {
        expect(datartAvailability("Ihned k odeslání")).toBe("in_stock");
        expect(datartAvailability("Není skladem")).toBe("out_of_stock");
        expect(datartAvailability("Očekáváme do 12. 12.")).toBe("preorder");
        expect(datartAvailability("Na dotaz")).toBe("unknown");
        expect(datartAvailability(undefined)).toBe("unknown");
    });

    test("a JSON-LD condition the table does not know is unknown; no stated condition is new", () => {
        expect(datartCondition("RefurbishedCondition")).toBe("refurbished");
        expect(datartCondition("constructor")).toBe("unknown");
        expect(datartCondition("Rozbalené")).toBe("unknown");
        expect(datartCondition(null)).toBe("new");
    });
});

describe("datart links", () => {
    test("a storefront link must be on the shop's own https origin, its port included", () => {
        expect(datartUrl("https://www.datart.cz/a.html")).toBe("https://www.datart.cz/a.html");
        expect(datartUrl("https://www.datart.cz:8443/a.html")).toBeNull();
        expect(datartUrl("http://www.datart.cz/a.html")).toBeNull();
        expect(datartUrl("blob:https://www.datart.cz/1f0c")).toBeNull();
    });
});

describe("datart probe and detail", () => {
    test("probe answers unknown for every id: a stock source is decided by complete category reads", async () => {
        const ctx = testContext({ source: "datart", responder: () => null });
        const answers = await datart.probe({ ids: ["SONPS5PRO"], controlId: null, options: undefined }, ctx);

        expect(answers).toEqual([
            { sourceId: "SONPS5PRO", state: "unknown", why: "stock source: decided by complete category reads" },
        ]);
        expect(ctx.urls).toHaveLength(0);
    });

    test("detail reads the product page JSON-LD when the url is known, else answers unknown", async () => {
        const body = await fixture("product.html");
        const url = "https://www.datart.cz/herni-konzole-sony-playstation-5-pro-ps711000050719-bila";
        const ctx = testContext({ source: "datart", responder: () => ({ body }) });
        const answer = await datart.detail({ id: "SONPS5PRO", url, options: undefined }, ctx);

        expect(answer).toMatchObject({
            state: "alive",
            listing: {
                sourceId: "SONPS5PRO",
                price: { kind: "exact", czk: 35_990 },
                availability: "out_of_stock",
                condition: "new",
            },
        });
        expect(await datart.detail({ id: "SONPS5PRO", options: undefined }, ctx)).toMatchObject({ state: "unknown" });
    });
});
