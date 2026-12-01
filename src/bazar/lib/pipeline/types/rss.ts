import { defineSourceType, SourceSchemaError } from "@app/bazar/lib/pipeline/define";
import type { TextPage } from "@app/bazar/lib/pipeline/types/http-get";
import { type ParsedFeedItem, parseFeed } from "@genesiscz/utils/feed/parse";

const FEED_MARKER = /<(rss|feed|channel)[\s>]/i;

/** RSS 2.0 or Atom items. A feed is a window of the newest items, so it always reports complete: false. */
export const rss = defineSourceType(
    { kind: "rss", describe: "RSS or Atom items; a feed is a window, never complete" },
    (step) => () =>
        step<readonly TextPage[], ParsedFeedItem[]>(async (pages, ctx) => {
            const items: ParsedFeedItem[] = [];

            for (const page of pages) {
                const feed = parseFeed(page.body);

                if (feed.items.length === 0 && !FEED_MARKER.test(page.body)) {
                    throw new SourceSchemaError(ctx.source, `${page.url} is not an RSS or Atom feed`);
                }

                items.push(...feed.items);
            }

            return { data: items, coverage: { complete: false } };
        })
);
