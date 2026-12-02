import { z } from "zod";

export const BAZOS_BASE_URL = "https://www.bazos.cz";
/** ads.php answers at most 210 rows per request (limit=1000 returned 210, 2026-12-01). */
export const BAZOS_PAGE_CAP = 210;
/** Ids per bulk probe request: 200 asked ids plus the control id stay under the page cap. */
export const BAZOS_PROBE_BATCH = 200;

export const bazosQuerySchema = z.object({
    section: z.string().min(1).default("PC"),
    category: z.number().int().positive().default(25),
    query: z.string().min(1).default("ps5"),
    priceFrom: z.number().int().nonnegative().optional(),
    priceTo: z.number().int().nonnegative().optional(),
});
export type BazosQuery = z.output<typeof bazosQuerySchema>;

export const bazosOptionsSchema = z.object({
    pageLimit: z.number().int().min(1).max(BAZOS_PAGE_CAP).default(BAZOS_PAGE_CAP),
    /** A full walk that needs more pages than this stops and reports complete: false. */
    maxPages: z.number().int().min(1).default(20),
    baseUrl: z.url().default(BAZOS_BASE_URL),
});
export type BazosOptions = z.output<typeof bazosOptionsSchema>;

/**
 * An ad link as an absolute https URL on bazos.cz or one of its subdomains (pc.bazos.cz), else null. A relative link
 * resolves against BAZOS_BASE_URL; a link to another host or scheme is never stored as a Bazos listing URL.
 */
export function bazosListingUrl(url: string): string | null {
    if (!URL.canParse(url, BAZOS_BASE_URL)) {
        return null;
    }

    const parsed = new URL(url, BAZOS_BASE_URL);
    const host = parsed.hostname.toLowerCase();
    const trusted = parsed.protocol === "https:" && (host === "bazos.cz" || host.endsWith(".bazos.cz"));
    return trusted ? parsed.href : null;
}

/** The url field: made absolute, and refused (the row fails the schema) when it is not a Bazos https link. */
const listingUrl = z
    .string()
    .min(1)
    .transform((url) => bazosListingUrl(url))
    .pipe(z.string());

/** "true"/"false" strings in list rows, a boolean in the detail. */
const flag = z.union([z.enum(["true", "false"]), z.boolean()]);

/** One row of ads.php (list or bulk probe). Unknown fields are kept for the snapshot. */
export const bazosAdRowSchema = z.looseObject({
    id: z.string().regex(/^\d+$/),
    from: z.string(),
    title: z.string(),
    price_formatted: z.string(),
    currency: z.string().optional(),
    image_thumbnail: z.string().optional(),
    locality: z.string().optional(),
    topped: flag,
    url: listingUrl,
    views: z.string().optional(),
});
export type BazosAdRow = z.output<typeof bazosAdRowSchema>;

/** ad-detail-2.php. A removed ad answers 410 with {"idad": "1", "status": "deleted"}. */
export const bazosDetailSchema = z.looseObject({
    id: z.string().regex(/^\d+$/),
    from: z.string().optional(),
    status: z.string().optional(),
    topped: flag.optional(),
    title: z.string(),
    description: z.string().nullable().optional(),
    price_formatted: z.string(),
    name: z.string().optional(),
    zip_code: z.string().optional(),
    locality: z.string().optional(),
    category: z.object({ id: z.string(), title: z.string() }).partial().optional(),
    url: listingUrl,
    images: z.array(z.string()).optional(),
    image_thumbnail: z.string().optional(),
});
export type BazosDetail = z.output<typeof bazosDetailSchema>;

export const bazosDeletedSchema = z.looseObject({ status: z.literal("deleted") });
