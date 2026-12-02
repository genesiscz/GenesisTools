import type { ReadRequest, StepContext } from "@app/bazar/lib/pipeline/define";
import { defineSourceType, SourceBlockedError, SourceSchemaError } from "@app/bazar/lib/pipeline/define";
import { adToListing, detailToListing } from "@app/bazar/lib/sources/bazos/normalize";
import type { BazosAdRow, BazosOptions, BazosQuery } from "@app/bazar/lib/sources/bazos/schema";
import {
    BAZOS_PROBE_BATCH,
    bazosAdRowSchema,
    bazosDeletedSchema,
    bazosDetailSchema,
} from "@app/bazar/lib/sources/bazos/schema";
import { errorText, JSON_HEADERS, parseJsonBody } from "@app/bazar/lib/sources/shared";
import type { ProbeAnswer } from "@app/bazar/lib/sources/types";
import { FetchHttpError } from "@app/fetch/lib/fetcher";

interface AdsPage {
    /** Rows as the API sent them, before the schema. The paging guard counts these. */
    sent: number;
    rows: BazosAdRow[];
    refused: number;
    total: number | null;
}

export function bazosSearchUrl(input: { query: BazosQuery; options: BazosOptions; offset: number }): string {
    const { query, options, offset } = input;
    const params = new URLSearchParams({
        offset: String(offset),
        limit: String(options.pageLimit),
        section: query.section,
        category: String(query.category),
        query: query.query,
        sort: "date",
    });

    if (query.priceFrom !== undefined) {
        params.set("price_from", String(query.priceFrom));
    }

    if (query.priceTo !== undefined) {
        params.set("price_to", String(query.priceTo));
    }

    return `${options.baseUrl}/api/v1/ads.php?${params}`;
}

/** ad_id[]=... repeated; the brackets stay literal, as PHP reads them. */
export function bazosBulkUrl(input: { ids: readonly string[]; options: BazosOptions }): string {
    const ids = input.ids.map((id) => `ad_id[]=${encodeURIComponent(id)}`).join("&");
    return `${input.options.baseUrl}/api/v1/ads.php?${ids}&limit=210`;
}

export function parseAdRows(body: unknown, source: string): Omit<AdsPage, "total"> {
    if (!Array.isArray(body)) {
        throw new SourceSchemaError(source, "ads.php did not answer a JSON array");
    }

    const rows: BazosAdRow[] = [];
    let refused = 0;

    for (const item of body) {
        const parsed = bazosAdRowSchema.safeParse(item);

        if (parsed.success) {
            rows.push(parsed.data);
        } else {
            refused++;
        }
    }

    return { sent: body.length, rows, refused };
}

async function fetchAds(url: string, ctx: StepContext): Promise<AdsPage> {
    const page = await ctx.http.get({ url, transport: "plain", headers: { ...JSON_HEADERS } });
    const parsed = parseAdRows(parseJsonBody(page.body, ctx.source, "ads.php"), ctx.source);
    const header = page.headers["x-total-count"];
    const total = header !== undefined && /^\d+$/.test(header.trim()) ? Number(header.trim()) : null;
    return { ...parsed, total };
}

/**
 * ads.php with offset paging. depth "head" reads offset 0 only and is never complete. depth "full" walks to
 * x-total-count, and is complete only when every page returned min(limit, total - offset) rows, the total did not
 * move during the walk, no page repeated an id (the first one included) and no row failed the schema: a short page, a
 * shifted total, a repeated row (the pages slid, or the API sent a row twice) or a refused row means rows may be
 * missing, which must never look like removals.
 */
export const bazosAds = defineSourceType(
    { kind: "bazos-api", describe: "ads.php: offset paging, x-total-count, page cap 210" },
    (step) => () =>
        step<ReadRequest<BazosQuery, BazosOptions>, BazosAdRow[]>(async ({ query, options, depth }, ctx) => {
            const limit = options.pageLimit;
            const first = await fetchAds(bazosSearchUrl({ query, options, offset: 0 }), ctx);
            const rows = new Map<string, BazosAdRow>();
            let refused = first.refused;
            let examined = first.sent;
            let requests = 1;
            let repeatedFirst = 0;

            for (const row of first.rows) {
                if (rows.has(row.id)) {
                    repeatedFirst++;
                } else {
                    rows.set(row.id, row);
                }
            }

            if (depth === "head") {
                return {
                    data: [...rows.values()],
                    coverage: {
                        complete: false,
                        totalReported: first.total,
                        requests,
                        skipped: { row_schema: refused },
                        examined,
                    },
                };
            }

            const total = first.total;

            if (total === null) {
                throw new SourceSchemaError(ctx.source, "ads.php sent no x-total-count header");
            }

            if (first.sent === 0 && total > 0) {
                throw new SourceSchemaError(ctx.source, `page 1 is empty while x-total-count is ${total}`);
            }

            let complete = first.sent === Math.min(limit, total);

            if (repeatedFirst > 0) {
                ctx.log.warn("bazos: the first page repeats an id", { repeated: repeatedFirst });
                complete = false;
            }

            for (let offset = limit; complete && offset < total; offset += limit) {
                if (requests >= options.maxPages) {
                    ctx.log.warn("bazos: full walk hit the page limit", { total, pages: requests });
                    complete = false;
                    break;
                }

                const page = await fetchAds(bazosSearchUrl({ query, options, offset }), ctx);
                requests++;
                refused += page.refused;
                examined += page.sent;
                let repeated = 0;

                for (const row of page.rows) {
                    if (rows.has(row.id)) {
                        repeated++;
                    } else {
                        rows.set(row.id, row);
                    }
                }

                if (repeated > 0) {
                    ctx.log.warn("bazos: a page repeated ids already read", { offset, repeated });
                    complete = false;
                }

                if (page.total !== total) {
                    ctx.log.warn("bazos: x-total-count moved during the walk", { from: total, to: page.total, offset });
                    complete = false;
                }

                if (page.sent !== Math.min(limit, total - offset)) {
                    ctx.log.warn("bazos: page length differs from the expected rows", {
                        offset,
                        sent: page.sent,
                        expected: Math.min(limit, total - offset),
                    });
                    complete = false;
                }
            }

            return {
                data: [...rows.values()],
                coverage: {
                    complete: complete && refused === 0,
                    totalReported: total,
                    requests,
                    skipped: { row_schema: refused },
                    examined,
                },
            };
        })
);

function unknownAll(ids: readonly string[], why: string): ProbeAnswer[] {
    return ids.map((sourceId) => ({ sourceId, state: "unknown", why }));
}

/**
 * One bulk request per 200 ids answers which are still up. The request also asks for one control id that this run
 * saw alive: if the control is missing from the answer, the answer is not trusted and every id is unknown. An id
 * that is absent while the control is present is gone (absent_in_bulk). Without a control id, absence proves nothing,
 * and neither does it when the answer held a row that failed the schema: that row may be the absent id.
 */
export async function bazosProbe(
    input: { ids: readonly string[]; controlId: string | null; options: BazosOptions },
    ctx: StepContext
): Promise<ProbeAnswer[]> {
    const { controlId, options } = input;
    const answers = new Map<string, ProbeAnswer>();
    const ids = [...new Set(input.ids)];
    const observedAt = ctx.now();

    for (let start = 0; start < ids.length; start += BAZOS_PROBE_BATCH) {
        const batch = ids.slice(start, start + BAZOS_PROBE_BATCH);
        const asked = controlId && !batch.includes(controlId) ? [...batch, controlId] : batch;
        let present: Map<string, BazosAdRow>;
        let refused: number;

        try {
            const page = await fetchAds(bazosBulkUrl({ ids: asked, options }), ctx);
            present = new Map(page.rows.map((row) => [row.id, row]));
            refused = page.refused;
        } catch (error) {
            for (const answer of unknownAll(batch, `bulk probe failed: ${errorText(error)}`)) {
                answers.set(answer.sourceId, answer);
            }

            if (error instanceof SourceBlockedError) {
                for (const answer of unknownAll(
                    ids.slice(start + BAZOS_PROBE_BATCH),
                    `source blocked: ${error.reason}`
                )) {
                    answers.set(answer.sourceId, answer);
                }

                break;
            }

            continue;
        }

        if (controlId && !present.has(controlId)) {
            for (const answer of unknownAll(batch, `control id ${controlId} is missing from the bulk answer`)) {
                answers.set(answer.sourceId, answer);
            }

            continue;
        }

        for (const sourceId of batch) {
            const row = present.get(sourceId);

            if (row) {
                answers.set(sourceId, { sourceId, state: "alive", listing: adToListing(row, observedAt) });
            } else if (controlId && refused > 0) {
                answers.set(sourceId, {
                    sourceId,
                    state: "unknown",
                    why: `absent, but the bulk answer refused ${refused} row(s) that may hold it`,
                });
            } else if (controlId) {
                answers.set(sourceId, { sourceId, state: "gone", reason: "absent_in_bulk" });
            } else {
                answers.set(sourceId, {
                    sourceId,
                    state: "unknown",
                    why: "absent, but no control id to trust the absence",
                });
            }
        }
    }

    return input.ids.map((sourceId) => answers.get(sourceId) ?? { sourceId, state: "unknown", why: "not asked" });
}

/**
 * ad-detail-2.php. HTTP 410 (or 404), or a body with status "deleted", is gone; a detail that matches its schema is
 * alive with text; a detail that does not match, or any other failure, is unknown and proves nothing either way.
 */
export async function bazosDetail(
    input: { id: string; options: BazosOptions },
    ctx: StepContext
): Promise<ProbeAnswer> {
    const sourceId = input.id;
    const url = `${input.options.baseUrl}/api/v1/ad-detail-2.php?ad_id=${encodeURIComponent(sourceId)}`;

    try {
        const page = await ctx.http.get({ url, transport: "plain", headers: { ...JSON_HEADERS } });
        const body = parseJsonBody(page.body, ctx.source, "ad-detail-2.php");

        if (bazosDeletedSchema.safeParse(body).success) {
            return { sourceId, state: "gone", reason: "http_410" };
        }

        const detail = bazosDetailSchema.safeParse(body);

        if (!detail.success) {
            return { sourceId, state: "unknown", why: `detail does not match its schema: ${detail.error.message}` };
        }

        if (detail.data.id !== sourceId) {
            return {
                sourceId,
                state: "unknown",
                why: `the detail answer is for ad ${detail.data.id}, not ${sourceId}`,
            };
        }

        return { sourceId, state: "alive", listing: detailToListing(detail.data) };
    } catch (error) {
        if (error instanceof FetchHttpError && error.status === 410) {
            return { sourceId, state: "gone", reason: "http_410" };
        }

        if (error instanceof FetchHttpError && error.status === 404) {
            return { sourceId, state: "gone", reason: "http_404" };
        }

        ctx.log.warn("bazos: detail failed", { id: sourceId, error: errorText(error) });
        return { sourceId, state: "unknown", why: errorText(error) };
    }
}
