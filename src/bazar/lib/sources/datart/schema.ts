import { z } from "zod";

export const DATART_CATEGORY_URLS = [
    "https://www.datart.cz/herni-konzole-playstation-5-pro.html",
    "https://www.datart.cz/herni-konzole-playstation-5.html",
] as const;
/** The category pages list 22 products per page (limit=22 in the sort links, 2026-12-01). */
export const DATART_PAGE_SIZE = 22;

export const datartQuerySchema = z.object({
    urls: z
        .array(z.url())
        .min(1)
        .default(() => [...DATART_CATEGORY_URLS]),
});
export type DatartQuery = z.output<typeof datartQuerySchema>;

export const datartOptionsSchema = z.object({});
export type DatartOptions = z.output<typeof datartOptionsSchema>;

/** The JSON of one product tile's data-gtm-data-product attribute. Unknown fields are kept for the snapshot. */
export const datartTileSchema = z.looseObject({
    item_id: z.string().min(1),
    item_name: z.string().min(1),
    item_brand: z.string().optional(),
    item_category: z.string().optional(),
    price: z.number().nonnegative(),
    type_price: z.string().optional(),
    item_availability_store: z.string().optional(),
    item_availability_state: z.string().optional(),
});
export type DatartTile = z.output<typeof datartTileSchema>;
