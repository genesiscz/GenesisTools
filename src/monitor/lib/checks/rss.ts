import { parseFeed } from "@genesiscz/utils/feed/parse";
import { logger } from "@genesiscz/utils/logger";
import type { CheckResult, ParsedFeedItem, Watcher } from "../types";
import { readBounded } from "./body";
import { describeFetchError, timedFetch } from "./http";

export { parseFeed } from "@genesiscz/utils/feed/parse";

const MAX_FEED_BYTES = 5 * 1024 * 1024;

export function filterItems(items: ParsedFeedItem[], filters: string[] | undefined): ParsedFeedItem[] {
    if (!filters || filters.length === 0) {
        return items;
    }

    const needles = filters.map((filter) => filter.toLowerCase());

    return items.filter((item) => {
        const haystack = `${item.title} ${item.summary ?? ""}`.toLowerCase();

        return needles.some((needle) => haystack.includes(needle));
    });
}

/**
 * A feed is "up" when it downloads and parses. The items travel in `items`;
 * the core diffs them against what it has already seen and delivers the new ones.
 */
export async function checkRss(watcher: Pick<Watcher, "target" | "config" | "timeoutMs">): Promise<CheckResult> {
    let response: Response;
    let latencyMs: number;

    try {
        const fetched = await timedFetch(
            watcher.target,
            {
                method: "GET",
                headers: {
                    Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5",
                    // Some feeds (status.x.ai) sit behind a bot wall that lets browsers through.
                    "User-Agent":
                        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128 Safari/537.36 genesis-tools-monitor/1.0",
                },
            },
            watcher.timeoutMs
        );
        response = fetched.response;
        latencyMs = fetched.latencyMs;
    } catch (error) {
        logger.debug({ error, target: watcher.target }, "monitor: feed fetch failed");

        return {
            status: "down",
            latencyMs: null,
            httpStatus: null,
            detail: describeFetchError(error, watcher.timeoutMs),
        };
    }

    if (!response.ok) {
        // The scheduler polls forever, and an unread body keeps its socket
        // checked out of the fetch pool until GC. A feed answering 429 on a
        // 60 s watcher would leak 1440 undrained streams a day.
        await response.body?.cancel().catch((cancelError) => {
            logger.debug({ cancelError, target: watcher.target }, "monitor: feed body cancel failed");
        });

        return {
            status: "down",
            latencyMs,
            httpStatus: response.status,
            detail: `${response.status} ${response.statusText} · ${latencyMs} ms`,
        };
    }

    const { text: xml, truncated } = await readBounded(response, MAX_FEED_BYTES);

    if (truncated) {
        return {
            status: "down",
            latencyMs,
            httpStatus: response.status,
            detail: `feed is larger than ${Math.round(MAX_FEED_BYTES / 1024 / 1024)} MB, not parsed`,
        };
    }

    const feed = parseFeed(xml);

    if (feed.items.length === 0 && !/<(rss|feed|channel)[\s>]/i.test(xml)) {
        return {
            status: "down",
            latencyMs,
            httpStatus: response.status,
            detail: "response is not an RSS or Atom feed",
        };
    }

    const items = filterItems(feed.items, watcher.config.itemFilter);
    const newest = items[0];
    const detail = newest
        ? `${items.length} item${items.length === 1 ? "" : "s"} · latest: ${newest.title.slice(0, 80)} · ${latencyMs} ms`
        : `feed parsed, no matching items · ${latencyMs} ms`;

    return {
        status: "up",
        latencyMs,
        httpStatus: response.status,
        detail,
        meta: { feedTitle: feed.title },
        items,
    };
}
