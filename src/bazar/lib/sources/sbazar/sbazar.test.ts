import { describe, expect, test } from "bun:test";
import { runRead } from "@app/bazar/lib/pipeline/run-read";
import { type FakeResponse, testContext } from "@app/bazar/lib/pipeline/test-context";
import { sbazar } from "@app/bazar/lib/sources/sbazar";
import { itemToListing } from "@app/bazar/lib/sources/sbazar/normalize";
import { sbazarItemSchema } from "@app/bazar/lib/sources/sbazar/schema";
import { sha256Hex } from "@app/bazar/lib/sources/shared";
import { SafeJSON } from "@genesiscz/utils/json";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = (name: string) => Bun.file(new URL(name, FIXTURES)).text();
const NOW = new Date("2026-12-01T00:29:00.000Z");
const QUERY = { phrase: "ps5" };

function syntheticItem(id: number): unknown {
    return {
        id,
        name: `PS5 test ${id}`,
        price: 10_000,
        price_by_agreement: false,
        create_date: "2026-11-30T10:00:00",
        sorting_date: "2026-11-30T10:00:00",
        is_reserved: false,
        seo_name: `${id}-ps5-test`,
        user: { id: 7, user_service: { shop_url: "seller-z" } },
    };
}

function searchApi(input: { total: number; rowsAt?: (offset: number, limit: number) => number }) {
    return (url: URL): FakeResponse | null => {
        const offset = Number(url.searchParams.get("offset"));
        const limit = Number(url.searchParams.get("limit"));
        const count = input.rowsAt?.(offset, limit) ?? Math.max(0, Math.min(limit, input.total - offset));
        const results = Array.from({ length: count }, (_, index) => syntheticItem(1_000_000 + offset + index));
        return { body: SafeJSON.stringify({ pagination: { limit, offset, total: input.total }, results }) };
    };
}

const read = (ctx: ReturnType<typeof testContext>, depth: "head" | "full") =>
    runRead({ source: sbazar, query: QUERY, options: undefined, route: "api", depth }, ctx);

describe("sbazar api route", () => {
    test("the fixture rows normalize: agreement price, reserved, Prague times with offset, url and seller key", async () => {
        const body = await fixture("search.json");
        const ctx = testContext({ source: "sbazar", responder: () => ({ body }), now: NOW });
        const result = await read(ctx, "head");

        expect(result).toMatchObject({ status: "ok", complete: false });
        expect(ctx.urls[0]).toContain("category_id=816");
        expect(ctx.urls[0]).toContain("sort=-create_date");
        expect(ctx.urls[0]).toContain("limit=200");

        const byId = new Map(result.listings.map((listing) => [listing.sourceId, listing]));
        const reserved = byId.get("235439835");

        expect(reserved).toMatchObject({ availability: "reserved", price: { kind: "exact", czk: 1100 } });
        expect(reserved?.url).toBe("https://www.sbazar.cz/seller-a/detail/235439835-007-first-light-ps5");
        expect(reserved?.seller.key).toBe(sha256Hex("1000"));
        expect(byId.get("236404348")?.price).toEqual({ kind: "agreement" });
        expect(byId.get("236385157")?.postedAt).toMatch(/^2026-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+01:00$/);
        expect(byId.get("236385157")?.imageUrl).toStartWith("https://");
    });

    test("a price of 0 is agreement, never a real price; summer times get +02:00", () => {
        const item = sbazarItemSchema.parse({
            ...(syntheticItem(5) as object),
            price: 0,
            create_date: "2026-07-01T12:00:00",
        });
        const listing = itemToListing(item);

        expect(listing.price).toEqual({ kind: "agreement" });
        expect(listing.postedAt).toBe("2026-07-01T12:00:00+02:00");
    });

    test("a full walk is complete only when it reaches pagination.total with full pages", async () => {
        const full = testContext({ source: "sbazar", responder: searchApi({ total: 481 }), now: NOW });
        const result = await read(full, "full");

        expect(result).toMatchObject({ status: "ok", complete: true, coverage: { totalReported: 481, requests: 3 } });
        expect(result.listings).toHaveLength(481);

        const short = testContext({
            source: "sbazar",
            responder: searchApi({
                total: 481,
                rowsAt: (offset, limit) => (offset === 200 ? 199 : Math.min(limit, 481 - offset)),
            }),
            now: NOW,
        });

        expect(await read(short, "full")).toMatchObject({ status: "partial", complete: false });
    });

    test("a page that repeats ids (newest-first pages slid) or a row that fails the schema makes the walk partial", async () => {
        const slid = testContext({
            source: "sbazar",
            responder: (url) => {
                const offset = Number(url.searchParams.get("offset"));
                const results = Array.from({ length: Math.min(200, 481 - offset) }, (_, index) =>
                    syntheticItem(1_000_000 + Math.max(0, offset - 1) + index)
                );
                return { body: SafeJSON.stringify({ pagination: { limit: 200, offset, total: 481 }, results }) };
            },
            now: NOW,
        });
        const refused = testContext({
            source: "sbazar",
            responder: () => ({
                body: SafeJSON.stringify({
                    pagination: { limit: 200, offset: 0, total: 3 },
                    results: [syntheticItem(1), { id: 2 }, syntheticItem(3)],
                }),
            }),
            now: NOW,
        });

        expect(await read(slid, "full")).toMatchObject({ status: "partial", complete: false });
        expect(await read(refused, "full")).toMatchObject({
            complete: false,
            coverage: { skipped: { row_schema: 1 } },
        });
    });

    test("a first page that sends one id twice makes a full walk partial", async () => {
        const ctx = testContext({
            source: "sbazar",
            responder: () => ({
                body: SafeJSON.stringify({
                    pagination: { limit: 200, offset: 0, total: 2 },
                    results: [syntheticItem(1), syntheticItem(1)],
                }),
            }),
            now: NOW,
        });

        expect(await read(ctx, "full")).toMatchObject({ status: "partial", complete: false });
    });

    test("a total past the API window (10 000 rows by default) can never be complete", async () => {
        const ctx = testContext({ source: "sbazar", responder: searchApi({ total: 1000 }), now: NOW });
        const options = { pageLimit: 200, maxWindow: 600 };
        const result = await runRead({ source: sbazar, query: QUERY, options, route: "api", depth: "full" }, ctx);

        expect(result).toMatchObject({ status: "partial", complete: false });
        expect(ctx.urls.map((url) => new URL(url).searchParams.get("offset"))).toEqual(["0", "200", "400"]);
    });
});

describe("sbazar probe and detail", () => {
    test("one request per id: active is alive, 404 is gone http_404, inactive is gone inactive_status", async () => {
        const item = await fixture("item.json");
        const missing = await fixture("item-missing.json");
        const inactive = SafeJSON.stringify({
            result: {
                ...SafeJSON.parse(item, { strict: true }).result,
                id: 2,
                status: "inactive",
                deactivation_reason: "sold",
            },
        });
        const ctx = testContext({
            source: "sbazar",
            responder: (url) => {
                const id = url.pathname.split("/").at(-1);

                if (id === "236378116") {
                    return { body: item };
                }

                if (id === "2") {
                    return { body: inactive };
                }

                return { status: 404, body: missing };
            },
        });
        const answers = await sbazar.probe({ ids: ["236378116", "1", "2"], controlId: null, options: undefined }, ctx);

        expect(answers[0]).toMatchObject({ sourceId: "236378116", state: "alive" });
        expect(answers[1]).toEqual({ sourceId: "1", state: "gone", reason: "http_404" });
        expect(answers[2]).toEqual({ sourceId: "2", state: "gone", reason: "inactive_status" });
        expect(ctx.urls).toHaveLength(3);
    });

    test("an answer for another id proves nothing: an inactive payload of another ad is unknown, never gone", async () => {
        const item = await fixture("item.json");
        const other = SafeJSON.stringify({
            result: {
                ...SafeJSON.parse(item, { strict: true }).result,
                status: "inactive",
                deactivation_reason: "sold",
            },
        });
        const ctx = testContext({ source: "sbazar", responder: () => ({ body: other }) });
        const answers = await sbazar.probe({ ids: ["2"], controlId: null, options: undefined }, ctx);

        expect(answers).toEqual([
            { sourceId: "2", state: "unknown", why: "the item answer is for id 236378116, not 2" },
        ]);
    });

    test("raw is built from an allowlist: the seller id, address fields and new contact keys never pass", () => {
        const item = sbazarItemSchema.parse({
            ...(syntheticItem(5) as object),
            phone_obfuscated: "000 *** ***",
            contact_email: "alice@example.com",
            locality: {
                municipality: "Plzeň",
                district: "Plzeň-město",
                region: "Plzeňský kraj",
                zip: "30100",
                address: "Example street 1",
                street: "Example street",
                housenumber: "1",
                streetnumber: "1",
            },
            user: { id: 4242, unique_url: "alice", user_service: { shop_url: "seller-z", shop_name: "Alice" } },
        });
        const raw = itemToListing(item).raw;

        expect(raw).toMatchObject({
            id: 5,
            locality: { municipality: "Plzeň", zip: "30100" },
            user: { user_service: { shop_url: "seller-z" } },
        });
        expect(SafeJSON.stringify(raw)).not.toMatch(/4242|alice|Alice|Example street|housenumber|000 \*/);
    });

    test("detail carries the description, and the seller's name never reaches raw", async () => {
        const item = await fixture("item.json");
        const ctx = testContext({ source: "sbazar", responder: () => ({ body: item }) });
        const answer = await sbazar.detail({ id: "236378116", options: undefined }, ctx);

        if (answer.state !== "alive" || !answer.listing) {
            throw new Error(`expected alive, got ${answer.state}`);
        }

        expect(answer.listing).toMatchObject({ descriptionComplete: true, price: { kind: "exact", czk: 29_500 } });
        expect(answer.listing.description).toContain("PS5 Pro");
        expect(SafeJSON.stringify(answer.listing.raw)).not.toMatch(/Alice Example|portrait_url|unique_url/);
    });

    test("a block stops the probe and leaves the rest unknown", async () => {
        const ctx = testContext({ source: "sbazar", responder: () => ({ status: 429, body: "slow down" }) });
        const answers = await sbazar.probe({ ids: ["1", "2", "3"], controlId: null, options: undefined }, ctx);

        expect(answers.map((answer) => answer.state)).toEqual(["unknown", "unknown", "unknown"]);
        expect(ctx.urls).toHaveLength(1);
    });
});
