import { z } from "zod";

export const SBAZAR_BASE_URL = "https://www.sbazar.cz";
/** The API refuses offset + limit above 10 000 with HTTP 422 (zenisjan/sbazar-scraper main.py:88-93). */
export const SBAZAR_MAX_WINDOW = 10_000;

export const sbazarQuerySchema = z.object({
    phrase: z.string().min(1).default("ps5"),
    categoryId: z.number().int().positive().default(816),
    priceFrom: z.number().int().nonnegative().optional(),
    priceTo: z.number().int().nonnegative().optional(),
});
export type SbazarQuery = z.output<typeof sbazarQuerySchema>;

export const sbazarOptionsSchema = z.object({
    pageLimit: z.number().int().min(1).max(1000).default(200),
    /** The largest offset + limit the API accepts. */
    maxWindow: z.number().int().min(1).max(SBAZAR_MAX_WINDOW).default(SBAZAR_MAX_WINDOW),
    baseUrl: z.url().default(SBAZAR_BASE_URL),
});
export type SbazarOptions = z.output<typeof sbazarOptionsSchema>;

const locality = z
    .looseObject({
        municipality: z.string().optional(),
        district: z.string().optional(),
        region: z.string().optional(),
        zip: z.string().optional(),
    })
    .nullable()
    .optional();

/** One search row. Times are Prague wall-clock strings without a zone. Unknown fields are kept for the snapshot. */
export const sbazarItemSchema = z.looseObject({
    id: z.number().int(),
    name: z.string(),
    price: z.number(),
    price_by_agreement: z.boolean(),
    create_date: z.string(),
    edit_date: z.string().nullable().optional(),
    sorting_date: z.string().nullable().optional(),
    is_reserved: z.boolean(),
    topped: z.boolean().optional(),
    locality,
    images: z.array(z.looseObject({ url: z.string() })).optional(),
    seo_name: z.string(),
    user: z.looseObject({ id: z.number().int(), user_service: z.looseObject({ shop_url: z.string() }) }),
});
export type SbazarItem = z.output<typeof sbazarItemSchema>;

/** GET /api/v1/items/<id>: the search row plus description, status and deactivation_reason. */
export const sbazarDetailSchema = sbazarItemSchema.extend({
    description: z.string().nullable().optional(),
    status: z.string(),
    deactivation_reason: z.unknown().optional(),
});
export type SbazarDetail = z.output<typeof sbazarDetailSchema>;

export const sbazarSearchEnvelope = z.object({
    pagination: z.object({ limit: z.number(), offset: z.number(), total: z.number().int().nonnegative() }),
    results: z.array(z.unknown()),
});

export const sbazarDetailEnvelope = z.object({ result: z.unknown() });
