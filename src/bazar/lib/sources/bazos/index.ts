import type { ReadRequest } from "@app/bazar/lib/pipeline/define";
import { mapStep, pipe } from "@app/bazar/lib/pipeline/define";
import { httpGet } from "@app/bazar/lib/pipeline/types/http-get";
import { rss } from "@app/bazar/lib/pipeline/types/rss";
import { bazosAds, bazosDetail, bazosProbe } from "@app/bazar/lib/sources/bazos/api";
import { adToListing, feedItemToListing } from "@app/bazar/lib/sources/bazos/normalize";
import type { BazosOptions, BazosQuery } from "@app/bazar/lib/sources/bazos/schema";
import { bazosOptionsSchema, bazosQuerySchema } from "@app/bazar/lib/sources/bazos/schema";
import { defineSource } from "@app/bazar/lib/sources/define";

/** The robots-clean feed: rss.php by rubric and category. A search term (hledat=) is disallowed by robots.txt. */
function feedUrl({ query, options }: ReadRequest<BazosQuery, BazosOptions>): Array<{ url: string }> {
    const params = new URLSearchParams({ rub: query.section.toLowerCase(), cat: String(query.category) });
    return [{ url: `${options.baseUrl}/rss.php?${params}` }];
}

export const bazos = defineSource({
    id: "bazos",
    label: "Bazos.cz",
    lifecycle: "listing",
    facts: {
        bulkProbe: true,
        descriptionInList: false,
        sellerInList: false,
        soldFlag: false,
        absenceMeansGone: false,
        postedAtReliable: false,
        botProtection: "none",
        paid: false,
    },
    policy: {
        robots: "unknown",
        checkedAt: "2026-12-01",
        note: "app API not in robots.txt; terms ask consent for API use; checked 2026-12-01",
    },
    query: bazosQuerySchema,
    options: bazosOptionsSchema,
    defaults: {
        pacing: { minGapMs: 3000, jitterMs: 1500, cooldownMinutes: 60 },
        sweep: { everyMinutes: 15, fullEveryMinutes: 180 },
        options: bazosOptionsSchema.parse({}),
    },
    routes: {
        api: pipe(bazosAds()).normalize(adToListing),
        rss: pipe(mapStep("bazos-feed-url", feedUrl))
            .to(httpGet({ transport: "plain" }))
            .to(rss())
            .normalize(feedItemToListing),
    },
    defaultRoute: "api",
    probe: bazosProbe,
    detail: bazosDetail,
});
