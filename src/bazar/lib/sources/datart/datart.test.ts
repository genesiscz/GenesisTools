import { describe, expect, test } from "bun:test";
import { runRead } from "@app/bazar/lib/pipeline/run-read";
import { testContext } from "@app/bazar/lib/pipeline/test-context";
import { datart } from "@app/bazar/lib/sources/datart";
import { datartAvailability } from "@app/bazar/lib/sources/datart/normalize";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => Bun.file(new URL(name, FIXTURES)).text();
const PRO_URL = "https://www.datart.cz/herni-konzole-playstation-5-pro.html";
const PS5_URL = "https://www.datart.cz/herni-konzole-playstation-5.html";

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
        expect(pro?.url).toStartWith("https://www.datart.cz/");
        expect(pro?.url).toContain("playstation-5-pro");
        expect(result.listings.some((listing) => listing.availability === "in_stock")).toBe(true);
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
