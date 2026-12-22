import { describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import {
    createRequestRecorder,
    expiredRequestDays,
    memoryRequestRecorder,
    pruneRequestLog,
    readRequestFile,
    recordingTransports,
    redactEntry,
    requestLogCutoff,
    requestStatusLabel,
    trashWithRm,
} from "@app/bazar/lib/pipeline/request-log";
import { runRead } from "@app/bazar/lib/pipeline/run-read";
import { fakeFetcher, testContext } from "@app/bazar/lib/pipeline/test-context";
import { htmlAttrJson } from "@app/bazar/lib/pipeline/types/html-attr-json";
import { httpGet, type TextPage } from "@app/bazar/lib/pipeline/types/http-get";
import { rss } from "@app/bazar/lib/pipeline/types/rss";
import { bazos } from "@app/bazar/lib/sources/bazos";
import { defineSource, defineSources } from "@app/bazar/lib/sources/define";
import { sbazar } from "@app/bazar/lib/sources/sbazar";
import { openBazarDb } from "@app/bazar/lib/store/db";
import type { RawListing } from "@app/bazar/lib/types";
import { FetchBlockedError, Fetcher, FetchHttpError } from "@app/fetch/lib/fetcher";
import type { HttpTransport, TransportRequest, TransportResponse } from "@app/fetch/lib/types";
import { SafeJSON } from "@genesiscz/utils/json";
import * as removal from "@genesiscz/utils/rm";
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

    test("POST is refused, because Fetcher only sends GET, and the refusal records the method asked", async () => {
        const recorder = memoryRequestRecorder();
        const http = createPacedHttp({
            source: "s",
            pacing: { minGapMs: 0, jitterMs: 0, cooldownMinutes: 1 },
            store: memoryPacingStore(),
            fetcher: fakeFetcher(() => ({ body: "" })),
            recorder,
        });

        await expect(http.get({ url: "https://example.com", method: "POST" })).rejects.toThrow("POST");
        expect(recorder.entries[0]).toMatchObject({ sent: false, request: { method: "POST" } });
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

    test("a tile link with a non-web scheme is dropped, not emitted", async () => {
        const html = `<div class="box" data-row='{ "id": "a", "name": "n" }'><a href="javascript:alert(1)">x</a><img src="data:image/png;base64,AA"></div>`;
        const out = await step.run([page(html)], ctx);

        expect(out.data).toHaveLength(1);
        expect(out.data[0]?.href).toBeNull();
        expect(out.data[0]?.imageUrl).toBeNull();
    });

    test("a page with no rows makes the read not complete", async () => {
        const out = await step.run([page(tile('{ "id": "a", "name": "n" }', "/a")), page("<html></html>")], ctx);

        expect(out.coverage?.complete).toBe(false);
    });

    test("a refused value counts toward maxPerPage: a full page with one bad row is not complete", async () => {
        const capped = htmlAttrJson({
            attribute: "data-row",
            schema: z.object({ id: z.string(), name: z.string() }),
            key: (row) => row.id,
            maxPerPage: 3,
        });
        const full = [tile('{ "id": "a", "name": "n" }', "/a"), tile('{ "id": "b", "name": "n" }', "/b")];
        const withBad = await capped.run([page([...full, tile('{ "id": "c" }', "/c")].join("\n"))], ctx);
        const short = await capped.run([page(full.join("\n"))], ctx);

        expect(withBad.data).toHaveLength(2);
        expect(withBad.coverage?.complete).toBe(false);
        expect(short.coverage?.complete).toBe(true);
    });

    test("only a real attribute of an element counts: comments, scripts and a longer attribute name never do", async () => {
        const html = [
            `<!-- <div data-row='{ "id": "c", "name": "comment" }'></div> -->`,
            `<script>var tpl = "<div data-row='{ \\"id\\": \\"s\\", \\"name\\": \\"script\\" }'>";</script>`,
            `<div x-data-row='{ "id": "x", "name": "suffix" }'></div>`,
            `<div class="box" data-row = '{ "id": "a", "name": "n > m" }'><a href="/a.html">a</a></div>`,
        ].join("\n");
        const out = await step.run([page(html)], ctx);

        expect(out.data.map((row) => [row.value.id, row.value.name, row.href])).toEqual([
            ["a", "n > m", "https://example.com/a.html"],
        ]);
        expect(out.coverage).toMatchObject({ skipped: {}, examined: 1 });
    });

    test("maxPerPage counts tiles before the dedupe: a full page with a repeated tile is not complete", async () => {
        const capped = htmlAttrJson({
            attribute: "data-row",
            schema: z.object({ id: z.string(), name: z.string() }),
            key: (row) => row.id,
            maxPerPage: 3,
        });
        const html = [
            tile('{ "id": "a", "name": "n" }', "/a"),
            tile('{ "id": "a", "name": "n" }', "/a"),
            tile('{ "id": "b", "name": "n" }', "/b"),
        ].join("\n");
        const out = await capped.run([page(html)], ctx);

        expect(out.data).toHaveLength(2);
        expect(out.coverage).toMatchObject({ complete: false, examined: 3 });
    });

    test("the link and image come from the element that carries the value, single-quoted ones included", async () => {
        const html = [
            `<div class="box" data-row='{ "id": "a", "name": "n" }'><span>no link here</span></div>`,
            `<nav><a href="/promo.html">promo</a></nav>`,
            `<div class="box" data-row='{ "id": "b", "name": "n" }'><div><a href='/b.html'>b</a></div><img src='/b.jpg'></div>`,
        ].join("\n");
        const out = await step.run([page(html)], ctx);

        expect(out.data.map((row) => [row.value.id, row.href, row.imageUrl])).toEqual([
            ["a", null, null],
            ["b", "https://example.com/b.html", "https://example.com/b.jpg"],
        ]);
    });
});

function fakeTransport(answer: (request: TransportRequest) => TransportResponse | Error): HttpTransport {
    return {
        name: "plain",
        async send(request) {
            const result = answer(request);

            if (result instanceof Error) {
                throw result;
            }

            return result;
        },
        async close() {},
    };
}

describe("request log", () => {
    test("the status cell escapes control characters of a stored remote error", () => {
        const label = requestStatusLabel({ sent: 1, error: "\u001b]0;pwned\u0007blocked: 403", status: null });

        expect(label).not.toContain("\u001b");
        expect(label).not.toContain("\u0007");
        expect(requestStatusLabel({ sent: 0, error: null, status: null })).toBe("refused");
        expect(requestStatusLabel({ sent: 1, error: null, status: 200 })).toBe("200");
    });

    test("a 200, a 404 with its body and a timeout are each recorded in full", async () => {
        const recorder = memoryRequestRecorder();
        const plain = fakeTransport((request): TransportResponse | Error => {
            if (request.url.endsWith("/ok")) {
                return { status: 200, headers: { "x-total-count": "3" }, body: "[1,2,3]" };
            }

            if (request.url.endsWith("/gone")) {
                return { status: 410, headers: {}, body: '{"status":"deleted"}' };
            }

            const timeout = new Error("The operation timed out.");
            timeout.name = "TimeoutError";
            return timeout;
        });
        const fetcher = new Fetcher({
            transports: recordingTransports({ source: "bazos", runId: 7, recorder, inner: { plain } }),
        });

        await fetcher.get({ url: "https://example.com/ok", transport: "plain", headers: { "user-agent": "t" } });
        await expect(fetcher.get({ url: "https://example.com/gone", transport: "plain" })).rejects.toBeInstanceOf(
            FetchHttpError
        );
        await expect(fetcher.get({ url: "https://example.com/slow", transport: "plain" })).rejects.toThrow("timed out");

        const [ok, gone, slow] = recorder.entries;
        expect(ok.response).toEqual({ status: 200, headers: { "x-total-count": "3" }, body: "[1,2,3]" });
        expect(ok.request.headers["user-agent"]).toBe("t");
        expect(ok.request.headers.Accept).toContain("text/html");
        expect(ok.runId).toBe(7);
        expect(gone.response?.body).toBe('{"status":"deleted"}');
        expect(slow.response).toBeNull();
        expect(slow.error).toEqual({ name: "TimeoutError", message: "The operation timed out." });
    });

    test("the stored copy has credential headers and query values redacted; the wire entry is unchanged", () => {
        const entry = {
            at: "2026-12-01T08:00:00.000Z",
            source: "s",
            runId: 1,
            transport: "plain" as const,
            sent: true,
            request: {
                url: "https://user:pass@example.com/a?offset=0&access_token=abc&apiKey=def&sid=ghi",
                method: "GET" as const,
                headers: { Authorization: "Bearer abc", Cookie: "s=1", Accept: "text/html" },
                timeoutMs: 1000,
            },
            response: { status: 200, headers: { "Set-Cookie": "s=2", "content-type": "text/html" }, body: "ok" },
            error: {
                name: "Error",
                message: "failed https://user:pass@example.com/a?offset=0&access_token=abc&apiKey=def&sid=ghi",
            },
            durationMs: 5,
            note: null,
        };
        const safe = redactEntry(entry);
        const text = SafeJSON.stringify(safe, { strict: true });

        expect(text).not.toMatch(/Bearer abc|s=1|s=2|pass|=abc|=def|=ghi/);
        expect(safe.request.headers).toEqual({
            Authorization: "[redacted]",
            Cookie: "[redacted]",
            Accept: "text/html",
        });
        expect(safe.response?.headers["content-type"]).toBe("text/html");
        expect(new URL(safe.request.url).searchParams.get("offset")).toBe("0");
        expect(entry.request.headers.Authorization).toBe("Bearer abc");
    });

    test("a request refused by a cooldown is recorded as not sent", async () => {
        const recorder = memoryRequestRecorder();
        const store = memoryPacingStore({ s: { nextAllowedAt: null, cooldownUntil: "2026-12-01T01:00:00.000Z" } });
        const http = createPacedHttp({
            source: "s",
            pacing: { minGapMs: 0, jitterMs: 0, cooldownMinutes: 10 },
            store,
            fetcher: fakeFetcher(() => ({ body: "never" })),
            now: () => T0,
            recorder,
        });

        await expect(http.get({ url: "https://example.com/x" })).rejects.toBeInstanceOf(SourceCooldownError);
        expect(recorder.entries).toHaveLength(1);
        expect(recorder.entries[0].sent).toBe(false);
        expect(recorder.entries[0].note).toContain("cooldown until");
    });

    test("the file recorder writes the full entry and an index row with the body's UTF-8 size", async () => {
        const root = mkdtempSync(join(tmpdir(), "bazar-requests-"));
        const db = openBazarDb({ path: ":memory:" });

        try {
            // An earlier version made the folder readable for every account.
            chmodSync(root, 0o755);
            const recorder = createRequestRecorder({ root, sql: db.raw });
            recorder.record({
                at: "2026-12-01T08:00:00.000Z",
                source: "sbazar",
                runId: 3,
                transport: "plain",
                sent: true,
                request: { url: "https://example.com/a", method: "GET", headers: {}, timeoutMs: 20000 },
                response: { status: 200, headers: { "content-type": "application/json" }, body: '{"results":["ž"]}' },
                error: null,
                durationMs: 120,
                note: null,
            });
            await recorder.flush();
            const row = db.raw
                .query<{ file: string; status: number; response_bytes: number }, []>(
                    "SELECT file, status, response_bytes FROM requests"
                )
                .get();
            expect(row?.status).toBe(200);
            expect(row?.response_bytes).toBe(18);
            expect(statSync(row?.file ?? "").mode & 0o077).toBe(0);
            expect(statSync(dirname(row?.file ?? "")).mode & 0o077).toBe(0);
            expect(statSync(root).mode & 0o077).toBe(0);
            expect(readRequestFile(row?.file ?? "").response?.body).toBe('{"results":["ž"]}');
        } finally {
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("two recorders of one root never write the same file", async () => {
        const root = mkdtempSync(join(tmpdir(), "bazar-requests-"));
        const db = openBazarDb({ path: ":memory:" });
        const entry = {
            at: "2026-12-01T08:00:00.000Z",
            source: "sbazar",
            runId: 3,
            transport: "plain" as const,
            sent: true,
            request: { url: "https://example.com/a", method: "GET" as const, headers: {}, timeoutMs: 20000 },
            response: { status: 200, headers: {}, body: "{}" },
            error: null,
            durationMs: 1,
            note: null,
        };

        try {
            const first = createRequestRecorder({ root, sql: db.raw });
            const second = createRequestRecorder({ root, sql: db.raw });
            first.record(entry);
            second.record(entry);
            await Promise.all([first.flush(), second.flush()]);
            const files = db.raw.query<{ file: string }, []>("SELECT file FROM requests").all();
            expect(new Set(files.map((row) => row.file)).size).toBe(2);
        } finally {
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("only day folders older than the keep window expire", () => {
        const days = ["2026-11-20", "2026-11-24", "2026-11-30", "notes"];
        expect(expiredRequestDays({ days, now: new Date("2026-12-01T12:00:00.000Z"), keepDays: 7 })).toEqual([
            "2026-11-20",
        ]);
        expect(requestLogCutoff({ now: new Date("2026-12-01T12:00:00.000Z"), keepDays: 7 })).toBe(
            "2026-11-24T00:00:00.000Z"
        );
    });

    test("prune removes index rows by the cutoff, the last millisecond of an expired day too, root or not", () => {
        const root = mkdtempSync(join(tmpdir(), "bazar-requests-"));
        const db = openBazarDb({ path: ":memory:" });
        const insert = (at: string) =>
            db.raw
                .query<never, [string]>(
                    `INSERT INTO requests (at, run_id, source, transport, sent, url, status, duration_ms, error, response_bytes, file)
                     VALUES (?, NULL, 's', 'plain', 1, 'https://example.com', 200, 1, NULL, 0, 'f')`
                )
                .run(at);
        const left = () => db.raw.query<{ at: string }, []>("SELECT at FROM requests ORDER BY at").all();
        const trashed: string[] = [];

        try {
            mkdirSync(join(root, "2026-11-20"));
            mkdirSync(join(root, "2026-11-24"));
            insert("2026-11-20T10:00:00.000Z");
            insert("2026-11-23T23:59:59.999Z");
            insert("2026-11-24T00:00:00.000Z");
            const now = new Date("2026-12-01T12:00:00.000Z");

            expect(
                pruneRequestLog({ root, sql: db.raw, keepDays: 7, now, trash: (paths) => trashed.push(...paths) })
            ).toBe(1);
            expect(trashed).toEqual([join(root, "2026-11-20")]);
            expect(left()).toEqual([{ at: "2026-11-24T00:00:00.000Z" }]);

            insert("2026-11-21T10:00:00.000Z");
            pruneRequestLog({ root: join(root, "missing"), sql: db.raw, keepDays: 7, now });
            expect(left()).toEqual([{ at: "2026-11-24T00:00:00.000Z" }]);
        } finally {
            db.close();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("an old day folder that no rm rule names goes, and one that a rule asks about stays", () => {
        const { target } = removal.planRemoval(
            [import.meta.path],
            removal.defaultRuleContext(removal.loadRmConfig(), removal.rmCallerFromRuntime(), process.cwd())
        )[0]!;
        const planned = (day: string, rule: string): removal.RmPlanItem => ({
            target: { ...target, path: `/requests/${day}` },
            verdict: { kind: "ask", rule, reason: rule },
        });
        const plan = spyOn(removal, "planRemoval").mockReturnValue([
            planned("2026-11-20", "default"),
            planned("2026-11-21", "git-tracked"),
        ]);
        const moved: string[] = [];
        const move = spyOn(removal, "moveToTrash").mockImplementation((requests) => {
            moved.push(...requests.map((request) => request.target.path));
            return null;
        });
        const drain = spyOn(removal, "kickDrainer").mockImplementation(() => undefined);

        try {
            trashWithRm(["/requests"]);
            expect(moved).toEqual(["/requests/2026-11-20"]);
        } finally {
            plan.mockRestore();
            move.mockRestore();
            drain.mockRestore();
        }
    });
});
