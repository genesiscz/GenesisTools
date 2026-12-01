import type { ReadRequest, StepContext } from "@app/bazar/lib/pipeline/define";
import { mapStep, pipe } from "@app/bazar/lib/pipeline/define";
import { htmlAttrJson } from "@app/bazar/lib/pipeline/types/html-attr-json";
import { httpGet } from "@app/bazar/lib/pipeline/types/http-get";
import { jsonld } from "@app/bazar/lib/pipeline/types/jsonld";
import { productToListing, tileToListing } from "@app/bazar/lib/sources/datart/normalize";
import type { DatartOptions, DatartQuery } from "@app/bazar/lib/sources/datart/schema";
import {
    DATART_PAGE_SIZE,
    datartOptionsSchema,
    datartQuerySchema,
    datartTileSchema,
} from "@app/bazar/lib/sources/datart/schema";
import { defineSource } from "@app/bazar/lib/sources/define";
import { errorText } from "@app/bazar/lib/sources/shared";
import type { ProbeAnswer } from "@app/bazar/lib/sources/types";

const DATART_ORIGIN = "https://www.datart.cz/";

const productPage = pipe(mapStep("datart-product-url", (url: string) => [{ url }]))
    .to(httpGet({ transport: "auto" }))
    .to(jsonld({ types: ["Product"] }));

/** The product page's JSON-LD, when the engine knows the listing's url. A shop SKU has no other detail source. */
async function datartDetail(
    input: { id: string; url?: string | null; options: DatartOptions },
    ctx: StepContext
): Promise<ProbeAnswer> {
    const sourceId = input.id;
    const url = input.url;

    if (!url?.startsWith(DATART_ORIGIN)) {
        return { sourceId, state: "unknown", why: "no datart product url known for this id" };
    }

    try {
        const { data } = await productPage.run(url, ctx);
        const product = data[0];

        if (!product) {
            return { sourceId, state: "unknown", why: "the product page has no JSON-LD Product" };
        }

        return { sourceId, state: "alive", listing: productToListing({ id: sourceId, url, product }) };
    } catch (error) {
        ctx.log.warn("datart: detail failed", { id: sourceId, error: errorText(error) });
        return { sourceId, state: "unknown", why: errorText(error) };
    }
}

export const datart = defineSource({
    id: "datart",
    label: "Datart.cz",
    lifecycle: "stock",
    facts: {
        bulkProbe: false,
        descriptionInList: false,
        sellerInList: false,
        soldFlag: false,
        absenceMeansGone: true,
        postedAtReliable: false,
        botProtection: "soft",
        paid: false,
    },
    policy: {
        robots: "allowed",
        checkedAt: "2026-12-01",
        note: "/vyhledavani disallowed; category pages only",
    },
    query: datartQuerySchema,
    options: datartOptionsSchema,
    defaults: {
        pacing: { minGapMs: 5000, jitterMs: 2000, cooldownMinutes: 120 },
        sweep: { everyMinutes: 30, fullEveryMinutes: 0 },
        options: datartOptionsSchema.parse({}),
    },
    routes: {
        gtm: pipe(
            mapStep("datart-urls", (r: ReadRequest<DatartQuery, DatartOptions>) => r.query.urls.map((url) => ({ url })))
        )
            .to(httpGet({ transport: "auto" }))
            .to(
                htmlAttrJson({
                    attribute: "data-gtm-data-product",
                    schema: datartTileSchema,
                    key: (tile) => tile.item_id,
                    maxPerPage: DATART_PAGE_SIZE,
                })
            )
            .normalize(tileToListing),
    },
    defaultRoute: "gtm",
    probe: async (input) =>
        input.ids.map((sourceId) => ({
            sourceId,
            state: "unknown",
            why: "stock source: decided by complete category reads",
        })),
    detail: datartDetail,
});
