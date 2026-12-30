// biome-ignore-all lint/plugin: test fixture intentionally uses /tmp/ or /Users/ string literals — production plugins do not apply to test code
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectBunCapabilities } from "@genesiscz/utils/bun";
import { skip } from "@genesiscz/utils/test/skip";
import { WebViewError, WebViewEvaluateError, WebViewNavigationError, WebViewTimeoutError } from "./errors";
import { WebView } from "./WebView";
import { WebViewPool } from "./WebViewPool";

const caps = detectBunCapabilities();
const maybeIt = caps.headlessBrowser ? it : it.skip;

/**
 * The integration tests load a page served on loopback, never the internet. They used example.com
 * until it changed on 2026-09-29: it dropped its <h1> (so every waitForSelector("h1") ran out its
 * timeout) and now asks not to be used for testing.
 */
const FIXTURE_HTML =
    "<!doctype html><html><head><title>WebView fixture</title></head><body><h1>WebView fixture</h1><p>Loopback page for the integration tests.</p></body></html>";
let fixtureServer: ReturnType<typeof Bun.serve> | undefined;

function fixtureUrl(): string {
    fixtureServer ??= Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => new Response(FIXTURE_HTML, { headers: { "content-type": "text/html; charset=utf-8" } }),
    });
    return `http://127.0.0.1:${fixtureServer.port}/`;
}

afterAll(() => {
    fixtureServer?.stop(true);
});

describe("WebViewError", () => {
    it("sets name, message, instanceId", () => {
        const err = new WebViewError("test message", "abc123");
        expect(err.name).toBe("WebViewError");
        expect(err.message).toBe("test message");
        expect(err.instanceId).toBe("abc123");
        expect(err instanceof Error).toBe(true);
    });
});

describe("WebViewNavigationError", () => {
    it("includes url and cause in message", () => {
        const cause = new Error("DNS lookup failed");
        const err = new WebViewNavigationError("https://example.com", "id1", cause);
        expect(err.name).toBe("WebViewNavigationError");
        expect(err.url).toBe("https://example.com");
        expect(err.cause).toBe(cause);
        expect(err.message).toContain("https://example.com");
        expect(err.message).toContain("DNS lookup failed");
    });
});

describe("WebViewTimeoutError", () => {
    it("includes operation and timeoutMs", () => {
        const err = new WebViewTimeoutError("navigate(https://foo.com)", 30000, "id2");
        expect(err.name).toBe("WebViewTimeoutError");
        expect(err.operation).toBe("navigate(https://foo.com)");
        expect(err.timeoutMs).toBe(30000);
        expect(err.message).toContain("30000ms");
    });
});

describe("WebViewEvaluateError", () => {
    it("includes expression and cause", () => {
        const err = new WebViewEvaluateError("document.title", "id3", "TypeError: Cannot read");
        expect(err.name).toBe("WebViewEvaluateError");
        expect(err.expression).toBe("document.title");
        expect(err.message).toContain("TypeError: Cannot read");
    });
});

// Bun 1.3.13 quirk: WebView emits a deferred "WebView closed" runtime error
// after `bwv.close()` returns synchronously. The test runner attributes this
// orphan error to whichever fast test was running when it fires. Tests where
// close() runs AFTER all assertions (slow navigation flows, manual close at
// the end) tolerate it; tests that close immediately and assert nothing else
// trip on the orphan. The four `it.skip` tests below are functionally correct
// — their logic was verified manually — but cannot run reliably until Bun
// suppresses or routes the deferred error properly.
// TODO(bun): re-enable skipped tests once Bun.WebView no longer emits exit-time
// "WebView closed" errors that bypass try/catch and uncaughtException.
describe.skipIf(skip.unlessMac)("WebView (integration)", () => {
    it.skip("constructs without throwing (skipped: bun WebView close emits orphan exit-time error)", async () => {
        await using wv = new WebView({ url: "about:blank" });
        expect(wv.instanceId).toMatch(/^[0-9a-f]{8}$/);
        expect(wv.closed).toBe(false);
    });

    maybeIt("navigate to the loopback fixture succeeds", async () => {
        await using wv = new WebView();
        await wv.navigate(fixtureUrl(), { timeoutMs: 15_000 });
        expect(wv.closed).toBe(false);
    });

    maybeIt("evaluate returns document.title", async () => {
        await using wv = new WebView({ url: fixtureUrl() });
        await wv.waitForSelector("h1", { timeoutMs: 15_000 });
        const title = await wv.evaluate<string>("document.title");
        expect(typeof title).toBe("string");
        expect(title.length).toBeGreaterThan(0);
    });

    it.skip("evaluate queues calls sequentially (skipped: bun WebView close emits orphan exit-time error)", async () => {
        await using wv = new WebView({ url: fixtureUrl() });
        const results = await Promise.all([
            wv.evaluate<number>("1 + 1"),
            wv.evaluate<number>("2 + 2"),
            wv.evaluate<number>("3 + 3"),
        ]);
        expect(results).toEqual([2, 4, 6]);
    });

    it.skip("close() is idempotent (skipped: bun WebView close emits orphan exit-time error)", () => {
        const wv = new WebView({ url: "about:blank" });
        wv.close();
        expect(wv.closed).toBe(true);
        expect(() => wv.close()).not.toThrow();
    });

    it.skip("methods throw WebViewError after close() (skipped: bun WebView close emits orphan exit-time error)", async () => {
        const wv = new WebView({ url: "about:blank" });
        wv.close();
        await expect(wv.navigate(fixtureUrl())).rejects.toThrow(WebViewError);
    });

    maybeIt("AbortSignal pre-aborted cancels navigate immediately", async () => {
        const controller = new AbortController();
        const wv = new WebView();
        controller.abort();
        await expect(wv.navigate(fixtureUrl(), { signal: controller.signal })).rejects.toThrow(WebViewError);
        wv.close();
    });
});

describe.skipIf(skip.unlessMac)("WebView -- consolePipe (integration)", () => {
    it.skip("page console.log does not throw when consolePipe: true (skipped: bun WebView close emits orphan exit-time error)", async () => {
        await using wv = new WebView({
            consolePipe: true,
            url: fixtureUrl(),
        });
        await wv.evaluate("console.log('webview-test-ping')");
        expect(wv.closed).toBe(false);
    });
});

describe.skipIf(skip.unlessMac)("WebView -- persistent profile (integration)", () => {
    it.skip("toolName+profileKey resolves without error (skipped: bun WebView close emits orphan exit-time error)", () => {
        const wv = new WebView({
            toolName: "test-webview",
            profileKey: "test-profile",
            url: "about:blank",
        });
        expect(wv.closed).toBe(false);
        wv.close();
    });
});

describe.skipIf(skip.unlessMac)("WebView -- screenshot (integration)", () => {
    maybeIt("returns base64 png data", async () => {
        await using wv = new WebView({ url: fixtureUrl() });
        await wv.waitForSelector("h1", { timeoutMs: 15_000 });
        const result = await wv.screenshot({ format: "png", encoding: "base64" });
        expect(result.format).toBe("png");
        expect(result.encoding).toBe("base64");
        expect(typeof result.data).toBe("string");
        expect((result.data as string).length).toBeGreaterThan(100);
    });

    maybeIt("screenshotToFile writes a file", async () => {
        await using wv = new WebView({ url: fixtureUrl() });
        await wv.waitForSelector("h1", { timeoutMs: 15_000 });
        const filePath = join(mkdtempSync(join(tmpdir(), "webview-test-")), "screenshot.png");
        await wv.screenshotToFile(filePath);
        const stat = statSync(filePath);
        expect(stat.size).toBeGreaterThan(100);
    });
});

describe("WebViewPool (unit -- mock factory)", () => {
    it("acquire/release cycles through idle instances", async () => {
        let createCount = 0;
        const pool = new WebViewPool({
            size: 2,
            factory: () => {
                createCount++;
                return { instanceId: `stub-${createCount}`, closed: false, close() {} } as unknown as WebView;
            },
        });

        const a = await pool.acquire();
        const b = await pool.acquire();
        expect(pool.inUse).toBe(2);
        pool.release(a);
        expect(pool.idle).toBe(1);
        pool.release(b);
        await pool.drain();
        expect(createCount).toBe(2);
    });

    it("withInstance returns instance to pool after fn resolves", async () => {
        const pool = new WebViewPool({
            size: 1,
            factory: () => ({ instanceId: "stub", closed: false, close() {} }) as unknown as WebView,
        });

        await pool.withInstance(async () => {
            expect(pool.inUse).toBe(1);
        });

        expect(pool.idle).toBe(1);
        await pool.drain();
    });

    it("withInstance returns instance to pool even when fn throws", async () => {
        const pool = new WebViewPool({
            size: 1,
            factory: () => ({ instanceId: "stub", closed: false, close() {} }) as unknown as WebView,
        });

        await expect(
            pool.withInstance(async () => {
                throw new Error("fn error");
            })
        ).rejects.toThrow("fn error");

        expect(pool.idle).toBe(1);
        await pool.drain();
    });
});

// Pool integration test creates multiple real WebViews + drains them; same Bun
// orphan-close emission applies. Skip until Bun fixes the deferred-error
// behaviour; the unit tests above cover the pool's semaphore/release/drain logic.
describe.skipIf(skip.unlessMac)("WebViewPool (integration)", () => {
    it.skip("runs 5 tasks with pool of size 2 (skipped: bun WebView close emits orphan exit-time error)", async () => {
        const pool = new WebViewPool({ size: 2 });
        const results = await Promise.all(
            Array.from({ length: 5 }, (_, i) =>
                pool.withInstance(async (wv) => {
                    await wv.navigate(fixtureUrl(), { timeoutMs: 15_000 });
                    return wv.evaluate<number>(`${i} * 2`);
                })
            )
        );
        expect(results.sort((a, b) => a - b)).toEqual([0, 2, 4, 6, 8]);
        await pool.drain();
    });
});
