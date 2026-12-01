import { describe, expect, test } from "bun:test";
import type { Coverage, Step, StepOutput } from "@app/bazar/lib/pipeline/define";
import {
    emptyCoverage,
    mapStep,
    mergeCoverage,
    pipe,
    SourceBlockedError,
    SourceSchemaError,
} from "@app/bazar/lib/pipeline/define";
import { createPacedHttp, memoryPacingStore, SourceCooldownError } from "@app/bazar/lib/pipeline/pacing";
import { runRead } from "@app/bazar/lib/pipeline/run-read";
import { fakeFetcher, testContext } from "@app/bazar/lib/pipeline/test-context";
import { htmlAttrJson } from "@app/bazar/lib/pipeline/types/html-attr-json";
import { httpGet, type TextPage } from "@app/bazar/lib/pipeline/types/http-get";
import { rss } from "@app/bazar/lib/pipeline/types/rss";
import { bazos } from "@app/bazar/lib/sources/bazos";
import { defineSource, defineSources } from "@app/bazar/lib/sources/define";
import { sbazar } from "@app/bazar/lib/sources/sbazar";
import type { RawListing } from "@app/bazar/lib/types";
import { FetchBlockedError } from "@app/fetch/lib/fetcher";
import { z } from "zod";

const T0 = new Date("2026-12-01T00:00:00.000Z");

function listing(sourceId: string): RawListing {
    return {
        sourceId,
        url: `https://example.com/${sourceId}`,
        title: `Item ${sourceId}`,
        description: null,
        descriptionComplete: false,
        price: { kind: "exact", czk: 100 },
        availability: "listed",
        condition: "unknown",
        imageUrl: null,
        locality: null,
        postedAt: null,
        bumpedAt: null,
        topped: false,
        seller: { key: null, kind: "unknown" },
        attributes: {},
        raw: null,
    };
}

function page(body: string, url = "https://example.com/list"): TextPage {
    return { url, status: 200, contentType: "text/html", headers: {}, body, via: "plain" };
}

describe("chain typing", () => {
    test("links whose types fit compile, and the misfits are compile errors", () => {
        const toUrls = mapStep("urls", (query: { term: string }) => [{ url: `https://example.com/?q=${query.term}` }]);
        const feed = pipe(toUrls)
            .to(httpGet({ transport: "plain" }))
            .to(rss());

        expect(feed.kinds).toEqual(["urls", "http-get", "rss"]);

        // @ts-expect-error rss() reads TextPage[], and the URL step makes UrlRequest[].
        pipe(toUrls).to(rss());

        const single = pipe(mapStep("one", (n: number) => ({ n })));
        // @ts-expect-error normalize needs a chain that ends in a list of rows.
        single.normalize(() => ({ skip: "x" }));

        // @ts-expect-error the key of each entry must equal the id of its source.
        defineSources({ bazos, other: sbazar });

        expect(defineSources({ bazos, sbazar }).bazos.id).toBe("bazos");
    });
});

describe("coverage merge", () => {
    test("worst wins: false beats true, true beats null, null stays null", () => {
        const base = emptyCoverage();

        expect(mergeCoverage(base, { complete: true }, 1).complete).toBe(true);
        expect(mergeCoverage(mergeCoverage(base, { complete: true }, 1), { complete: false }, 1).complete).toBe(false);
        expect(mergeCoverage(mergeCoverage(base, { complete: false }, 1), { complete: true }, 1).complete).toBe(false);
        expect(mergeCoverage(base, {}, 1).complete).toBeNull();
    });

    test("a chain sums requests and skips across its links", async () => {
        const counted = (coverage: Partial<Coverage>): Step<string[], string[]> => ({
            kind: "fixed",
            run: async (rows) => ({ data: rows, coverage }),
        });
        const chain = pipe(counted({ requests: 2, complete: true, skipped: { bad: 1 } }))
            .to(counted({ requests: 1, skipped: { bad: 2 } }))
            .normalize((row: string) => (row === "x" ? { skip: "x_row" } : listing(row)));
        const ctx = testContext({ source: "t", responder: () => null, now: T0 });
        const out = await chain.run(["a", "x", "b"], ctx);

        expect(out.data.map((row) => row.sourceId)).toEqual(["a", "b"]);
        expect(out.coverage).toMatchObject({ complete: true, requests: 3, skipped: { bad: 3, x_row: 1 }, rows: 2 });
    });
});

type Behaviour =
    | { kind: "rows"; rows: number; skipped?: number; complete: boolean | null }
    | { kind: "throw"; error: Error };

function probeSource(behaviour: { current: Behaviour }) {
    const step = {
        kind: "probe-step",
        run: async (): Promise<StepOutput<string[]>> => {
            const now = behaviour.current;

            if (now.kind === "throw") {
                throw now.error;
            }

            const ids = Array.from({ length: now.rows }, (_, index) => String(index));
            const bad = Array.from({ length: now.skipped ?? 0 }, () => "bad");
            return { data: [...ids, ...bad], coverage: { complete: now.complete } };
        },
    };

    return defineSource({
        id: "probe",
        label: "Probe",
        lifecycle: "listing",
        facts: {
            bulkProbe: false,
            descriptionInList: false,
            sellerInList: false,
            soldFlag: false,
            absenceMeansGone: false,
            postedAtReliable: false,
            botProtection: "none",
            paid: false,
        },
        policy: { robots: "allowed", checkedAt: "2026-12-01", note: "test" },
        query: z.object({ term: z.string(), page: z.number().default(1) }),
        options: z.object({}),
        defaults: {
            pacing: { minGapMs: 0, jitterMs: 0, cooldownMinutes: 1 },
            sweep: { everyMinutes: 1, fullEveryMinutes: 0 },
            options: {},
        },
        routes: { main: pipe(step).normalize((row: string) => (row === "bad" ? { skip: "bad_row" } : listing(row))) },
        defaultRoute: "main",
        probe: async () => [],
        detail: async (input) => ({ sourceId: input.id, state: "unknown", why: "test" }),
    });
}

describe("runRead", () => {
    const behaviour: { current: Behaviour } = { current: { kind: "rows", rows: 3, complete: true } };
    const source = probeSource(behaviour);
    const ctx = testContext({ source: "probe", responder: () => null, now: T0 });
    const read = (depth: "head" | "full") =>
        runRead({ source, query: { term: "ps5" }, options: {}, route: "main", depth }, ctx);

    test("complete only for status ok, depth full and coverage.complete === true", async () => {
        behaviour.current = { kind: "rows", rows: 3, complete: true };
        const full = await read("full");

        expect(full).toMatchObject({ status: "ok", complete: true, source: "probe", route: "main", depth: "full" });
        expect(full.listings).toHaveLength(3);
        expect(full.startedAt).toBe(T0.toISOString());
        expect((await read("head")).complete).toBe(false);

        behaviour.current = { kind: "rows", rows: 3, complete: null };
        expect(await read("full")).toMatchObject({ status: "partial", complete: false });

        behaviour.current = { kind: "rows", rows: 3, complete: false };
        expect(await read("full")).toMatchObject({ status: "partial", complete: false });
    });

    test("a refused-row share above maxSkipShare is schema_changed, at or below it the read stands", async () => {
        behaviour.current = { kind: "rows", rows: 8, skipped: 2, complete: true };
        expect(await read("full")).toMatchObject({ status: "ok", complete: true });

        behaviour.current = { kind: "rows", rows: 7, skipped: 3, complete: true };
        const failed = await read("full");

        expect(failed).toMatchObject({ status: "schema_changed", complete: false, listings: [] });
    });

    test("errors map to blocked, skipped_cooldown, schema_changed and failed", async () => {
        const cases: Array<[Error, string]> = [
            [new SourceBlockedError("probe", "HTTP 429"), "blocked"],
            [new FetchBlockedError("https://example.com", []), "blocked"],
            [new SourceCooldownError("probe", T0.toISOString()), "skipped_cooldown"],
            [new SourceSchemaError("probe", "envelope"), "schema_changed"],
            [new Error("socket hang up"), "failed"],
        ];

        for (const [error, status] of cases) {
            behaviour.current = { kind: "throw", error };
            const result = await read("full");

            expect(result).toMatchObject({ status, complete: false, listings: [] });
            expect("error" in result && result.error).toBeTruthy();
        }
    });

    test("the query key ignores key order and filled defaults", () => {
        expect(source.queryKey({ term: "ps5" })).toBe(source.queryKey({ page: 1, term: "ps5" }));
        expect(source.queryKey({ term: "ps5" })).not.toBe(source.queryKey({ term: "ps5 pro" }));
    });
});

describe("pacing", () => {
    test("a 403 starts a cooldown, and the cooldown refuses without a request until it ends", async () => {
        let clock = T0.getTime();
        let status = 403;
        const fetcher = fakeFetcher(() => ({ status, body: "{}" }));
        const store = memoryPacingStore();
        const http = createPacedHttp({
            source: "s",
            pacing: { minGapMs: 0, jitterMs: 0, cooldownMinutes: 30 },
            store,
            fetcher,
            now: () => new Date(clock),
        });

        await expect(http.get({ url: "https://example.com/a" })).rejects.toBeInstanceOf(SourceBlockedError);
        expect((await store.get("s")).cooldownUntil).toBe(new Date(clock + 30 * 60_000).toISOString());

        status = 200;
        await expect(http.get({ url: "https://example.com/b" })).rejects.toBeInstanceOf(SourceCooldownError);
        expect(fetcher.urls).toEqual(["https://example.com/a"]);

        clock += 31 * 60_000;
        expect((await http.get({ url: "https://example.com/c" })).status).toBe(200);
        expect(fetcher.urls).toHaveLength(2);
    });

    test("the gap is stored per source, and a wait ends on the run's signal", async () => {
        const store = memoryPacingStore();
        const controller = new AbortController();
        const fetcher = fakeFetcher(() => ({ body: "ok" }));
        const http = createPacedHttp({
            source: "s",
            pacing: { minGapMs: 60_000, jitterMs: 0, cooldownMinutes: 1 },
            store,
            fetcher,
            signal: controller.signal,
        });

        await http.get({ url: "https://example.com/1" });
        const next = (await store.get("s")).nextAllowedAt;

        expect(next).not.toBeNull();
        expect(Date.parse(next ?? "") - Date.now()).toBeGreaterThan(50_000);

        const waiting = http.get({ url: "https://example.com/2" });
        setTimeout(() => controller.abort(new Error("run deadline")), 20);

        await expect(waiting).rejects.toThrow("run deadline");
        expect(fetcher.urls).toHaveLength(1);
    });

    test("POST is refused, because Fetcher only sends GET", async () => {
        const http = createPacedHttp({
            source: "s",
            pacing: { minGapMs: 0, jitterMs: 0, cooldownMinutes: 1 },
            store: memoryPacingStore(),
            fetcher: fakeFetcher(() => ({ body: "" })),
        });

        await expect(http.get({ url: "https://example.com", method: "POST" })).rejects.toThrow("POST");
    });
});

describe("html-attr-json", () => {
    const tile = (json: string, href: string) =>
        `<div class="box" data-row='${json}'><a href="${href}">x</a><img src="/img/${href}.jpg"></div>`;
    const step = htmlAttrJson({
        attribute: "data-row",
        schema: z.object({ id: z.string(), name: z.string() }),
        key: (row) => row.id,
    });
    const ctx = testContext({ source: "t", responder: () => null });

    test("decodes entities, dedupes by key, keeps the tile link, and counts refused values", async () => {
        const html = [
            tile('{ "id": "a", "name": "TV 55\\&quot; &amp; more" }', "/a.html"),
            tile('{ "id": "a", "name": "repeat" }', "/again.html"),
            tile('{ "id": "b" }', "/b.html"),
            tile("{ not json", "/c.html"),
        ].join("\n");
        const out = await step.run([page(html)], ctx);

        expect(out.data).toHaveLength(1);
        expect(out.data[0]).toEqual({
            value: { id: "a", name: 'TV 55" & more' },
            pageUrl: "https://example.com/list",
            href: "https://example.com/a.html",
            imageUrl: "https://example.com/img//a.html.jpg",
        });
        expect(out.coverage).toMatchObject({ complete: true, skipped: { attr_schema: 1, attr_json: 1 } });
    });

    test("a page with no rows makes the read not complete", async () => {
        const out = await step.run([page(tile('{ "id": "a", "name": "n" }', "/a")), page("<html></html>")], ctx);

        expect(out.coverage?.complete).toBe(false);
    });
});
