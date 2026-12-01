import { pipe } from "@app/bazar/lib/pipeline/define";
import { defineSource } from "@app/bazar/lib/sources/define";
import { sbazarDetail, sbazarProbe, sbazarSearch } from "@app/bazar/lib/sources/sbazar/api";
import { itemToListing } from "@app/bazar/lib/sources/sbazar/normalize";
import { sbazarOptionsSchema, sbazarQuerySchema } from "@app/bazar/lib/sources/sbazar/schema";

export const sbazar = defineSource({
    id: "sbazar",
    label: "Sbazar.cz",
    lifecycle: "listing",
    facts: {
        bulkProbe: false,
        descriptionInList: false,
        sellerInList: true,
        soldFlag: false,
        absenceMeansGone: false,
        postedAtReliable: true,
        botProtection: "none",
        paid: false,
    },
    policy: {
        robots: "disallowed",
        checkedAt: "2026-12-01",
        note: "robots.txt Disallow: / for generic agents; JSON API used at low rate; checked 2026-12-01",
    },
    query: sbazarQuerySchema,
    options: sbazarOptionsSchema,
    defaults: {
        pacing: { minGapMs: 3000, jitterMs: 1500, cooldownMinutes: 60 },
        sweep: { everyMinutes: 30, fullEveryMinutes: 360 },
        options: sbazarOptionsSchema.parse({}),
    },
    routes: {
        api: pipe(sbazarSearch()).normalize(itemToListing),
    },
    defaultRoute: "api",
    probe: sbazarProbe,
    detail: sbazarDetail,
});
