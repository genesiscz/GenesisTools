import { describe, expect, test } from "bun:test";
import { checkRss, filterItems, parseFeed } from "./rss";

const RSS = `<?xml version="1.0" encoding="UTF-8" ?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>SpaceXAI System Status</title>
    <link>https://status.x.ai</link>
    <item>
      <title>[Grok (iOS)] Models outage</title>
      <link>https://status.x.ai/ios-app/INCc33a8af</link>
      <guid isPermaLink="false">INCc33a8af</guid>
      <description><![CDATA[<h3>Status: ACTIVE</h3><p>Severity: outage</p>]]></description>
      <pubDate>Thu, 03 Sep 2026 13:30:00 GMT</pubDate>
    </item>
    <item>
      <title>Resolved &amp; closed</title>
      <link>https://status.x.ai/web/INC1</link>
      <guid>INC1</guid>
      <pubDate>Wed, 02 Sep 2026 10:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>`;

describe("filterItems", () => {
    test("filterItems matches title or summary, case-insensitive", () => {
        const items = parseFeed(RSS).items;

        expect(filterItems(items, ["ios"]).map((item) => item.guid)).toEqual(["INCc33a8af"]);
        expect(filterItems(items, ["severity"]).map((item) => item.guid)).toEqual(["INCc33a8af"]);
        expect(filterItems(items, undefined)).toHaveLength(2);
    });
});

describe("checkRss", () => {
    test("a non-ok response cancels the body instead of leaking a pooled socket", async () => {
        // The scheduler polls forever; an unread body holds its socket out of
        // the fetch pool until GC, one per watcher per interval.
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(new TextEncoder().encode("rate limited"));
            },
            cancel() {
                cancelled = true;
            },
        });
        const realFetch = globalThis.fetch;
        globalThis.fetch = Object.assign(
            async () => new Response(body, { status: 429, statusText: "Too Many Requests" }),
            {
                preconnect: realFetch.preconnect,
            }
        );

        try {
            const result = await checkRss({ target: "https://a.dev/rss", config: {}, timeoutMs: 1_000 });

            expect(result.status).toBe("down");
            expect(result.httpStatus).toBe(429);
            expect(cancelled).toBe(true);
        } finally {
            globalThis.fetch = realFetch;
        }
    });
});
