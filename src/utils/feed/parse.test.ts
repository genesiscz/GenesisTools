import { describe, expect, test } from "bun:test";
import { parseFeed } from "./parse";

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

const ATOM = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Claude Status - Incident History</title>
  <entry>
    <id>tag:status.claude.com,2005:Incident/1</id>
    <published>2026-09-03T13:26:04Z</published>
    <title>Elevated errors on claude.ai</title>
    <link rel="alternate" href="https://status.claude.com/incidents/abc"/>
    <content type="html">&lt;p&gt;Investigating.&lt;/p&gt;</content>
  </entry>
</feed>`;

describe("parseFeed", () => {
    test("reads RSS 2.0 items with guid, link, date and stripped description", () => {
        const feed = parseFeed(RSS);

        expect(feed.title).toBe("SpaceXAI System Status");
        expect(feed.items).toHaveLength(2);
        expect(feed.items[0]).toEqual({
            guid: "INCc33a8af",
            title: "[Grok (iOS)] Models outage",
            link: "https://status.x.ai/ios-app/INCc33a8af",
            summary: "Status: ACTIVE Severity: outage",
            publishedAt: "2026-09-03T13:30:00.000Z",
        });
        expect(feed.items[1].title).toBe("Resolved & closed");
    });

    test("reads Atom entries with id, alternate link and content", () => {
        const feed = parseFeed(ATOM);

        expect(feed.title).toBe("Claude Status - Incident History");
        expect(feed.items).toEqual([
            {
                guid: "tag:status.claude.com,2005:Incident/1",
                title: "Elevated errors on claude.ai",
                link: "https://status.claude.com/incidents/abc",
                summary: "Investigating.",
                publishedAt: "2026-09-03T13:26:04.000Z",
            },
        ]);
    });

    test("an out-of-range numeric entity is left as written instead of throwing", () => {
        // `String.fromCodePoint(1114112)` throws RangeError, which used to
        // propagate out of the whole check and record nothing at all.
        const feed = parseFeed(
            `<rss><channel><item><title>bad &#1114112; entity</title><guid>x1</guid></item></channel></rss>`
        );

        expect(feed.items).toHaveLength(1);
        expect(feed.items[0].title).toBe("bad &#1114112; entity");
    });

    test("a valid numeric entity still decodes", () => {
        const feed = parseFeed(
            `<rss><channel><item><title>caf&#233; &#x2014; open</title><guid>x2</guid></item></channel></rss>`
        );

        expect(feed.items[0].title).toBe("café — open");
    });

    test("a feed with no item tag keeps its whole document, last byte included", () => {
        // `xml.search(...)` answers -1 with no <item>, and -1 is truthy, so the
        // old `|| xml.length` fallback never fired and the head was
        // xml.slice(0, -1). A body cut by a proxy right after the channel title
        // loses the `>` of `</title>`, and the title stops being readable.
        const feed = parseFeed(`<rss><channel><title>All quiet</title>`);

        expect(feed.title).toBe("All quiet");
        expect(feed.items).toEqual([]);
    });

    test("a document that starts at the first item has no channel title to read", () => {
        // The other half of the same expression: search answers 0 here, and
        // `0 || xml.length` widened the head to the whole document, so the
        // FIRST ITEM's title was reported as the name of the feed.
        const feed = parseFeed(`<item><title>Item one</title><guid>g1</guid></item>`);

        expect(feed.title).toBeNull();
        expect(feed.items.map((entry) => entry.title)).toEqual(["Item one"]);
    });

    test("an attribute link is entity-decoded, single-quoted ones included", () => {
        const feed = parseFeed(
            `<feed><entry><id>1</id><title>A</title><link href="https://x.example/?a=1&amp;b=2"/></entry><entry><id>2</id><title>B</title><link href='https://x.example/b'/></entry></feed>`
        );

        expect(feed.items.map((entry) => entry.link)).toEqual(["https://x.example/?a=1&b=2", "https://x.example/b"]);
    });

    test("a feed longer than the read limit gives the items before the limit", () => {
        const item = (n: number) => `<item><title>T${n}</title><guid>g${n}</guid></item>`;
        const filler = `<!--${"x".repeat(4_100_000)}-->`;
        const feed = parseFeed(
            `<rss><channel><title>Big</title>${item(1)}${item(2)}${filler}${item(3)}</channel></rss>`
        );

        expect(feed.items.map((one) => one.guid)).toEqual(["g1", "g2"]);
    });

    test("a closing item tag inside CDATA is text, not the end of the item", () => {
        const feed = parseFeed(
            `<rss><channel><item><title>A</title><description><![CDATA[<p>see </item> here</p>]]></description><guid>g1</guid></item></channel></rss>`
        );

        expect(feed.items).toEqual([{ guid: "g1", title: "A", link: null, summary: "see here", publishedAt: null }]);
    });

    test("an element-shaped string inside CDATA or a comment is never read as the item's field", () => {
        const xml = `<rss><channel><item>
            <description><![CDATA[<guid>fake</guid><title>fake title</title>]]></description>
            <!-- <link>https://evil.example/</link> -->
            <title>Real title</title>
            <link>https://example.com/real</link>
            <guid>real</guid>
        </item></channel></rss>`;

        expect(parseFeed(xml).items[0]).toMatchObject({
            guid: "real",
            title: "Real title",
            link: "https://example.com/real",
        });
    });

    test("an Atom link is the alternate one: a self or enclosure link before it is skipped", () => {
        const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
            <id>e1</id><title>t</title>
            <link rel="self" href="https://example.com/feed/e1.xml"/>
            <link rel="enclosure" href="https://example.com/e1.mp3"/>
            <link data-href="https://evil.example/" rel = "alternate" href = "https://example.com/e1"/>
        </entry></feed>`;

        expect(parseFeed(xml).items[0].link).toBe("https://example.com/e1");
    });

    test("an Atom link with no rel is the alternate link, and spaces around = are allowed", () => {
        const xml = `<feed><entry><id>e1</id><title>t</title><link href = 'https://example.com/e1'/></entry></feed>`;

        expect(parseFeed(xml).items[0].link).toBe("https://example.com/e1");
    });

    test("reads at most 50 items", () => {
        const items = Array.from({ length: 60 }, (_, index) => `<item><guid>g${index}</guid></item>`).join("");
        const feed = parseFeed(`<rss><channel>${items}</channel></rss>`);

        expect(feed.items).toHaveLength(50);
        expect(feed.items.at(-1)?.guid).toBe("g49");
    });
});
