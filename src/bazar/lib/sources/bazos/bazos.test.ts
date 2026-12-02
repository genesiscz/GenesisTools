import { describe, expect, test } from "bun:test";
import { runRead } from "@app/bazar/lib/pipeline/run-read";
import { type FakeResponse, testContext } from "@app/bazar/lib/pipeline/test-context";
import { bazos } from "@app/bazar/lib/sources/bazos";
import { parseBazosPrice } from "@app/bazar/lib/sources/bazos/normalize";
import { pragueLocalToIso, sha256Hex, zonedToPragueIso } from "@app/bazar/lib/sources/shared";
import { SafeJSON } from "@genesiscz/utils/json";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => Bun.file(new URL(name, FIXTURES)).text();
const NOW = new Date("2026-12-01T00:29:12.000Z");
const QUERY = { query: "ps5" };

function syntheticRows(count: number, from = 0): unknown[] {
    return Array.from({ length: count }, (_, index) => ({
        id: String(300_000_000 + from + index),
        from: "2026-11-30 10:00:00",
        title: `PS5 test ${from + index}`,
        price_formatted: "10 000 Kč",
        topped: "false",
        url: `https://pc.bazos.cz/inzerat/${300_000_000 + from + index}/ps5.php`,
    }));
}

/** ads.php that answers a total and, per offset, a number of rows (shorter than asked when a test wants that). */
function adsApi(input: {
    total: number | null;
    rowsAt?: (offset: number, limit: number) => number;
    totalAt?: (offset: number) => number;
}) {
    return (url: URL): FakeResponse | null => {
        if (url.pathname !== "/api/v1/ads.php") {
            return null;
        }

        const offset = Number(url.searchParams.get("offset"));
        const limit = Number(url.searchParams.get("limit"));
        const total = input.totalAt?.(offset) ?? input.total;
        const count = input.rowsAt?.(offset, limit) ?? Math.max(0, Math.min(limit, (total ?? 0) - offset));
        const headers: Record<string, string> = total === null ? {} : { "x-total-count": String(total) };
        return { body: SafeJSON.stringify(syntheticRows(count, offset)), headers };
    };
}

const read = (ctx: ReturnType<typeof testContext>, depth: "head" | "full", route = "api") =>
    runRead({ source: bazos, query: QUERY, options: undefined, route, depth }, ctx);

describe("bazos fixtures", () => {
    test("carry only invented ad ids, never the id of a real listing", async () => {
        const files = ["ads-page.json", "bulk.json", "detail.json", "detail-deleted.json", "feed.xml"];
        const ids = new Set<string>();

        for (const name of files) {
            const text = await Bun.file(new URL(name, FIXTURES)).text();

            for (const m of text.matchAll(/inzerat\/(\d+)|"id": "(\d{6,})"|\/img\/\d+\/\d+\/(\d+)\./g)) {
                ids.add(m[1] ?? m[2] ?? m[3] ?? "");
            }
        }

        expect(ids.size).toBeGreaterThan(0);
        expect([...ids].filter((id) => !id.startsWith("900000"))).toEqual([]);
    });
});

describe("zoned dates", () => {
    test("a date with its own zone converts; one without a zone is null, never read in the machine's zone", () => {
        expect(zonedToPragueIso("Tue, 01 Dec 2026 01:28:54 +0100")).toBe("2026-12-01T01:28:54+01:00");
        expect(zonedToPragueIso("2026-12-01T00:28:54.000Z")).toBe("2026-12-01T01:28:54+01:00");
        expect(zonedToPragueIso("Tue, 01 Dec 2026 00:28:54 GMT")).toBe("2026-12-01T01:28:54+01:00");
        expect(zonedToPragueIso("2026-12-01 01:28:54")).toBeNull();
    });

    test("a wall-clock date with a zone keeps its zone; trailing text is null, never cut off", () => {
        expect(pragueLocalToIso("2026-11-30 22:01:28")).toBe("2026-11-30T22:01:28+01:00");
        expect(pragueLocalToIso("2026-11-30T21:01:28Z")).toBe("2026-11-30T22:01:28+01:00");
        expect(pragueLocalToIso("2026-11-30T22:01:28+02:00")).toBe("2026-11-30T21:01:28+01:00");
        expect(pragueLocalToIso("2026-11-30 22:01:28 later")).toBeNull();
    });
});

describe("bazos prices", () => {
    test("each price string maps to its kind", () => {
        expect(parseBazosPrice("22 500 Kč")).toEqual({ kind: "exact", czk: 22_500 });
        expect(parseBazosPrice("1\u00a0999 Kč")).toEqual({ kind: "exact", czk: 1999 });
        expect(parseBazosPrice("190")).toEqual({ kind: "exact", czk: 190 });
        expect(parseBazosPrice("Dohodou")).toEqual({ kind: "agreement" });
        expect(parseBazosPrice("V textu")).toEqual({ kind: "in_text" });
        expect(parseBazosPrice("Nabídněte")).toEqual({ kind: "offer" });
        expect(parseBazosPrice("Zdarma")).toEqual({ kind: "free" });
        expect(parseBazosPrice("Vyměním")).toEqual({ kind: "unknown" });
        expect(parseBazosPrice("constructor")).toEqual({ kind: "unknown" });
        expect(parseBazosPrice("99 999 999 999 999 999 Kč")).toEqual({ kind: "unknown" });
        expect(parseBazosPrice("9".repeat(400))).toEqual({ kind: "unknown" });
    });
});

describe("bazos api route", () => {
    test("a head read parses the fixture rows: price kinds, topped, postedAt and absolute urls", async () => {
        const body = await fixture("ads-page.json");
        const ctx = testContext({
            source: "bazos",
            responder: () => ({ body, headers: { "x-total-count": "556" } }),
            now: NOW,
        });
        const result = await read(ctx, "head");

        expect(result).toMatchObject({ status: "ok", complete: false, coverage: { totalReported: 556, requests: 1 } });
        expect(ctx.urls).toHaveLength(1);
        expect(ctx.urls[0]).toContain("section=PC");
        expect(ctx.urls[0]).toContain("category=25");
        expect(ctx.urls[0]).toContain("limit=210");
        expect(ctx.urls[0]).toContain("sort=date");

        const byId = new Map(result.listings.map((listing) => [listing.sourceId, listing]));
        const topped = byId.get("900000103");
        const plain = byId.get("900000109");

        expect(topped).toMatchObject({ topped: true, postedAt: null, price: { kind: "exact", czk: 25_990 } });
        expect(plain).toMatchObject({
            topped: false,
            postedAt: "2026-11-30T22:59:18+01:00",
            price: { kind: "exact", czk: 900 },
        });
        expect(plain?.url).toStartWith("https://pc.bazos.cz/inzerat/900000109/");
        expect(byId.get("900000105")?.price).toEqual({ kind: "agreement" });
        expect(byId.get("900000106")?.price).toEqual({ kind: "in_text" });
        expect(byId.get("900000101")?.price).toEqual({ kind: "offer" });
    });

    test("a full walk reads every page to x-total-count and is complete", async () => {
        const ctx = testContext({ source: "bazos", responder: adsApi({ total: 450 }), now: NOW });
        const result = await read(ctx, "full");

        expect(result).toMatchObject({ status: "ok", complete: true, coverage: { totalReported: 450, requests: 3 } });
        expect(result.listings).toHaveLength(450);
        expect(ctx.urls.map((url) => new URL(url).searchParams.get("offset"))).toEqual(["0", "210", "420"]);
    });

    test("the truncation guard: a page shorter than min(limit, total - offset) makes the walk partial", async () => {
        const ctx = testContext({
            source: "bazos",
            responder: adsApi({
                total: 450,
                rowsAt: (offset, limit) => (offset === 210 ? 30 : Math.min(limit, 450 - offset)),
            }),
            now: NOW,
        });
        const result = await read(ctx, "full");

        expect(result).toMatchObject({ status: "partial", complete: false });
        expect(result.listings).toHaveLength(240);
    });

    test("a total that moves during the walk makes it partial", async () => {
        const ctx = testContext({
            source: "bazos",
            responder: adsApi({ total: 450, totalAt: (offset) => (offset === 0 ? 450 : 449) }),
            now: NOW,
        });

        expect(await read(ctx, "full")).toMatchObject({ status: "partial", complete: false });
    });

    test("a page that repeats ids already read makes the walk partial", async () => {
        const ctx = testContext({
            source: "bazos",
            responder: (url) => {
                const offset = Number(url.searchParams.get("offset"));
                const rows = syntheticRows(
                    offset === 210 ? 210 : Math.min(210, 450 - offset),
                    offset === 210 ? 0 : offset
                );
                return { body: SafeJSON.stringify(rows), headers: { "x-total-count": "450" } };
            },
            now: NOW,
        });

        expect(await read(ctx, "full")).toMatchObject({ status: "partial", complete: false });
    });

    test("a row that fails the schema makes a full walk partial: it may be any id", async () => {
        const ctx = testContext({
            source: "bazos",
            responder: () => {
                const rows = syntheticRows(5);
                rows[2] = { id: "300000002", title: "no price" };
                return { body: SafeJSON.stringify(rows), headers: { "x-total-count": "5" } };
            },
            now: NOW,
        });
        const result = await read(ctx, "full");

        expect(result).toMatchObject({ complete: false, coverage: { skipped: { row_schema: 1 } } });
        expect(result.listings).toHaveLength(4);
    });

    test("a list row keeps only allowed fields in raw: contact and exact-location fields never pass", async () => {
        const ctx = testContext({
            source: "bazos",
            responder: () => {
                const row = {
                    id: "300000000",
                    from: "2026-11-30 10:00:00",
                    title: "PS5 test 0",
                    price_formatted: "10 000 Kč",
                    topped: "false",
                    url: "https://pc.bazos.cz/inzerat/300000000/ps5.php",
                    name: "Alice",
                    phone: "000",
                    latitude: "50.0",
                    longitude: "14.0",
                };
                return { body: SafeJSON.stringify([row]), headers: { "x-total-count": "1" } };
            },
            now: NOW,
        });
        const result = await read(ctx, "head");

        expect(result.listings[0].raw).toMatchObject({ id: "300000000", title: "PS5 test 0" });
        expect(SafeJSON.stringify(result.listings[0].raw)).not.toMatch(/Alice|phone|latitude|longitude/);
    });

    test("a first page that sends one id twice makes a full walk partial", async () => {
        const ctx = testContext({
            source: "bazos",
            responder: () => {
                const [row] = syntheticRows(1);
                return { body: SafeJSON.stringify([row, row]), headers: { "x-total-count": "2" } };
            },
            now: NOW,
        });

        expect(await read(ctx, "full")).toMatchObject({ status: "partial", complete: false });
    });

    test("a row whose url is not a Bazos https link fails the schema; a relative one becomes absolute", async () => {
        const ctx = testContext({
            source: "bazos",
            responder: () => {
                const rows = syntheticRows(15) as Array<Record<string, unknown>>;
                rows[1].url = "https://evil.example/inzerat/300000001/ps5.php";
                rows[2].url = "http://pc.bazos.cz/inzerat/300000002/ps5.php";
                rows[3].url = "javascript:alert(1)";
                rows[4].url = "/inzerat/300000004/ps5.php";
                return { body: SafeJSON.stringify(rows), headers: { "x-total-count": "15" } };
            },
            now: NOW,
        });
        const result = await read(ctx, "head");

        expect(result.coverage.skipped).toEqual({ row_schema: 3 });
        expect(result.listings).toHaveLength(12);
        expect(result.listings.find((listing) => listing.sourceId === "300000004")?.url).toBe(
            "https://www.bazos.cz/inzerat/300000004/ps5.php"
        );
        expect(result.listings.every((listing) => listing.url.startsWith("https://"))).toBe(true);
    });

    test("a full read without x-total-count is schema_changed", async () => {
        const ctx = testContext({ source: "bazos", responder: adsApi({ total: null, rowsAt: () => 5 }), now: NOW });

        expect(await read(ctx, "full")).toMatchObject({ status: "schema_changed", complete: false });
    });
});

describe("bazos rss route", () => {
    test("feed items split title and price, and a feed is never complete", async () => {
        const body = await fixture("feed.xml");
        const ctx = testContext({ source: "bazos", responder: () => ({ body }), now: NOW });
        const result = await read(ctx, "full", "rss");

        expect(new URL(ctx.urls[0]).pathname).toBe("/rss.php");
        expect(ctx.urls[0]).toContain("rub=pc");
        expect(ctx.urls[0]).toContain("cat=25");
        expect(ctx.urls[0]).not.toContain("hledat");
        expect(result).toMatchObject({ status: "partial", complete: false });
        expect(result.listings[0]).toMatchObject({
            sourceId: "900000108",
            title: "Herní konzole Sony PlayStation 5 Pro nová",
            price: { kind: "exact", czk: 39_999 },
            descriptionComplete: false,
        });
        expect(result.listings.map((listing) => listing.price.kind)).toEqual(["exact", "exact", "in_text", "offer"]);
    });

    test("a feed item whose link leaves bazos.cz is skipped, never stored as a listing url", async () => {
        const body = (await fixture("feed.xml")).replace(
            "https://pc.bazos.cz/inzerat/900000108/",
            "https://evil.example/inzerat/900000108/"
        );
        const ctx = testContext({ source: "bazos", responder: () => ({ body }), now: NOW });
        const result = await read(ctx, "full", "rss");

        expect(result.listings.map((listing) => listing.sourceId)).not.toContain("900000108");
        expect(result.coverage.skipped.feed_untrusted_url).toBe(1);
    });

    test("the feed has no price filter, so priceFrom and priceTo bound exact prices here; other kinds stay", async () => {
        const body = await fixture("feed.xml");
        const ctx = testContext({ source: "bazos", responder: () => ({ body }), now: NOW });
        const all = await read(ctx, "full", "rss");
        const exact = all.listings.flatMap((listing) => (listing.price.kind === "exact" ? [listing.price.czk] : []));
        const priceTo = Math.min(...exact);
        const bounded = await runRead(
            { source: bazos, query: { ...QUERY, priceTo }, options: undefined, route: "rss", depth: "full" },
            testContext({ source: "bazos", responder: () => ({ body }), now: NOW })
        );

        expect(exact.length).toBeGreaterThan(1);
        expect(bounded.listings.map((listing) => listing.price)).toEqual([
            { kind: "exact", czk: priceTo },
            { kind: "in_text" },
            { kind: "offer" },
        ]);
    });
});

describe("bazos probe", () => {
    const bulk = fixture("bulk.json");
    const probe = async (ids: string[], controlId: string | null) => {
        const body = await bulk;
        const ctx = testContext({ source: "bazos", responder: () => ({ body }), now: NOW });
        const answers = await bazos.probe({ ids, controlId, options: undefined }, ctx);
        return { answers, urls: ctx.urls };
    };

    test("a present control id makes an absent id gone (absent_in_bulk) and a present one alive", async () => {
        const { answers, urls } = await probe(["900000107", "1"], "900000102");

        expect(answers[0]).toMatchObject({ sourceId: "900000107", state: "alive" });
        expect(answers[1]).toEqual({ sourceId: "1", state: "gone", reason: "absent_in_bulk" });
        expect(decodeURI(urls[0])).toContain("ad_id[]=900000107&ad_id[]=1&ad_id[]=900000102&limit=210");
    });

    test("a missing control id makes every answer unknown", async () => {
        const { answers } = await probe(["900000107", "1"], "999");

        expect(answers.map((answer) => answer.state)).toEqual(["unknown", "unknown"]);
    });

    test("a refused row in the bulk answer makes an absent id unknown: that row may be the id", async () => {
        const rows: unknown = SafeJSON.parse(await bulk, { strict: true });

        if (!Array.isArray(rows)) {
            throw new Error("bulk.json is not an array");
        }

        const body = SafeJSON.stringify([...rows, { id: "1", title: "no price" }]);
        const ctx = testContext({ source: "bazos", responder: () => ({ body }), now: NOW });
        const answers = await bazos.probe({ ids: ["900000107", "1"], controlId: "900000102", options: undefined }, ctx);

        expect(answers[0]).toMatchObject({ sourceId: "900000107", state: "alive" });
        expect(answers[1]).toMatchObject({ sourceId: "1", state: "unknown" });
    });

    test("without a control id, absence proves nothing", async () => {
        const { answers } = await probe(["900000107", "1"], null);

        expect(answers.map((answer) => answer.state)).toEqual(["alive", "unknown"]);
    });
});

describe("bazos detail", () => {
    test("an active ad is alive with its full description and a hashed seller key; the name never stays", async () => {
        const body = await fixture("detail.json");
        const ctx = testContext({ source: "bazos", responder: () => ({ body }), now: NOW });
        const answer = await bazos.detail({ id: "900000107", options: undefined }, ctx);

        if (answer.state !== "alive" || !answer.listing) {
            throw new Error(`expected alive, got ${answer.state}`);
        }

        expect(answer.listing.descriptionComplete).toBe(true);
        expect(answer.listing.description).toContain("Playstation 5 PRO");
        expect(answer.listing.seller.key).toBe(sha256Hex("Alice|100 00"));
        expect(answer.listing.attributes).toEqual({ category: "Herní konzole", categoryId: "25" });
        expect(answer.listing.postedAt).toBeNull();
        expect(SafeJSON.stringify(answer.listing.raw)).not.toMatch(/Alice|latitude|phone/);
    });

    test("HTTP 410, or a deleted status, is gone http_410", async () => {
        const deleted = await fixture("detail-deleted.json");
        const gone410 = testContext({ source: "bazos", responder: () => ({ status: 410, body: deleted }) });
        const gone200 = testContext({ source: "bazos", responder: () => ({ body: deleted }) });

        expect(await bazos.detail({ id: "1", options: undefined }, gone410)).toEqual({
            sourceId: "1",
            state: "gone",
            reason: "http_410",
        });
        expect(await bazos.detail({ id: "1", options: undefined }, gone200)).toMatchObject({ state: "gone" });
    });

    test("a detail answer for another ad id is unknown, never alive", async () => {
        const body = await fixture("detail.json");
        const ctx = testContext({ source: "bazos", responder: () => ({ body }), now: NOW });

        expect(await bazos.detail({ id: "1", options: undefined }, ctx)).toMatchObject({
            sourceId: "1",
            state: "unknown",
        });
    });
});
