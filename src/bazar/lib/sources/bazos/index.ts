import type { ListChain, ReadRequest } from "@app/bazar/lib/pipeline/define";
import { mapStep, pipe } from "@app/bazar/lib/pipeline/define";
import { httpGet } from "@app/bazar/lib/pipeline/types/http-get";
import { rss } from "@app/bazar/lib/pipeline/types/rss";
import { bazosAds, bazosDetail, bazosProbe } from "@app/bazar/lib/sources/bazos/api";
import { adToListing, feedItemToListing } from "@app/bazar/lib/sources/bazos/normalize";
import type { BazosOptions, BazosQuery } from "@app/bazar/lib/sources/bazos/schema";
import { bazosOptionsSchema, bazosQuerySchema } from "@app/bazar/lib/sources/bazos/schema";
import { defineSource } from "@app/bazar/lib/sources/define";
import type { RawListing } from "@app/bazar/lib/types";

/** The robots-clean feed: rss.php by rubric and category. A search term (hledat=) is disallowed by robots.txt. */
function feedUrl({ query, options }: ReadRequest<BazosQuery, BazosOptions>): Array<{ url: string }> {
    const params = new URLSearchParams({ rub: query.section.toLowerCase(), cat: String(query.category) });
    return [{ url: `${options.baseUrl}/rss.php?${params}` }];
}

function withinPrice(listing: RawListing, query: BazosQuery): boolean {
    if (listing.price.kind !== "exact") {
        return true;
    }

    const { czk } = listing.price;
    return (
        (query.priceFrom === undefined || czk >= query.priceFrom) &&
        (query.priceTo === undefined || czk <= query.priceTo)
    );
}

/**
 * The feed takes no price bounds, so the query's priceFrom and priceTo are applied here, as ads.php applies them on
 * the server. A listing without an exact price stays: the bound cannot judge it.
 */
function boundedByPrice(
    chain: ListChain<ReadRequest<BazosQuery, BazosOptions>>
): ListChain<ReadRequest<BazosQuery, BazosOptions>> {
    return {
        kinds: [...chain.kinds, "bazos-price-bound"],
        run: async (input, ctx) => {
            const result = await chain.run(input, ctx);
            const data = result.data.filter((listing) => withinPrice(listing, input.query));

            if (data.length < result.data.length) {
                ctx.log.debug("bazos: feed listings outside the price bounds left out", {
                    outside: result.data.length - data.length,
                });
            }

            return { data, coverage: { ...result.coverage, rows: data.length } };
        },
    };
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
        rss: boundedByPrice(
            pipe(mapStep("bazos-feed-url", feedUrl))
                .to(httpGet({ transport: "plain" }))
                .to(rss())
                .normalize(feedItemToListing)
        ),
    },
    defaultRoute: "api",
    probe: bazosProbe,
    detail: bazosDetail,
});
