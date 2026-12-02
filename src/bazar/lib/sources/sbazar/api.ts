import type { ReadRequest, StepContext } from "@app/bazar/lib/pipeline/define";
import { defineSourceType, SourceBlockedError, SourceSchemaError } from "@app/bazar/lib/pipeline/define";
import { detailToListing } from "@app/bazar/lib/sources/sbazar/normalize";
import type { SbazarItem, SbazarOptions, SbazarQuery } from "@app/bazar/lib/sources/sbazar/schema";
import {
    sbazarDetailEnvelope,
    sbazarDetailSchema,
    sbazarItemSchema,
    sbazarSearchEnvelope,
} from "@app/bazar/lib/sources/sbazar/schema";
import { errorText, JSON_HEADERS, parseJsonBody } from "@app/bazar/lib/sources/shared";
import type { ProbeAnswer } from "@app/bazar/lib/sources/types";
import { FetchHttpError } from "@app/fetch/lib/fetcher";

interface SearchPage {
    sent: number;
    rows: SbazarItem[];
    refused: number;
    total: number;
}

export function sbazarSearchUrl(input: { query: SbazarQuery; options: SbazarOptions; offset: number }): string {
    const { query, options, offset } = input;
    const params = new URLSearchParams({
        phrase: query.phrase,
        category_id: String(query.categoryId),
        limit: String(options.pageLimit),
        offset: String(offset),
        sort: "-create_date",
    });

    if (query.priceFrom !== undefined) {
        params.set("price_from", String(query.priceFrom));
    }

    if (query.priceTo !== undefined) {
        params.set("price_to", String(query.priceTo));
    }

    return `${options.baseUrl}/api/v1/items/search?${params}`;
}

export function parseSearchBody(body: unknown, source: string): SearchPage {
    const envelope = sbazarSearchEnvelope.safeParse(body);

    if (!envelope.success) {
        throw new SourceSchemaError(source, `search envelope: ${envelope.error.message}`);
    }

    const rows: SbazarItem[] = [];
    let refused = 0;

    for (const item of envelope.data.results) {
        const parsed = sbazarItemSchema.safeParse(item);

        if (parsed.success) {
            rows.push(parsed.data);
        } else {
            refused++;
        }
    }

    return { sent: envelope.data.results.length, rows, refused, total: envelope.data.pagination.total };
}

async function fetchSearch(url: string, ctx: StepContext): Promise<SearchPage> {
    const page = await ctx.http.get({ url, transport: "plain", headers: { ...JSON_HEADERS } });
    return parseSearchBody(parseJsonBody(page.body, ctx.source, "items/search"), ctx.source);
}

/**
 * items/search with offset paging, newest first. depth "head" reads offset 0 only and is never complete. depth
 * "full" walks to pagination.total inside the API's 10 000-row window, and is complete only when every page returned
 * min(limit, total - offset) rows, the total did not move, the walk reached the total, no page repeated an id (the
 * first one included; newest-first pages slide when an item is added and another removed) and no row failed the schema.
 */
export const sbazarSearch = defineSourceType(
    { kind: "sbazar-api", describe: "items/search: offset paging to pagination.total, window 10 000" },
    (step) => () =>
        step<ReadRequest<SbazarQuery, SbazarOptions>, SbazarItem[]>(async ({ query, options, depth }, ctx) => {
            const limit = options.pageLimit;
            const first = await fetchSearch(sbazarSearchUrl({ query, options, offset: 0 }), ctx);
            const rows = new Map<number, SbazarItem>();
            const total = first.total;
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
                        totalReported: total,
                        requests,
                        skipped: { row_schema: refused },
                        examined,
                    },
                };
            }

            if (first.sent === 0 && total > 0) {
                throw new SourceSchemaError(ctx.source, `page 1 is empty while pagination.total is ${total}`);
            }

            let complete = first.sent === Math.min(limit, total);
            let reached = first.sent;

            if (repeatedFirst > 0) {
                ctx.log.warn("sbazar: the first page repeats an id", { repeated: repeatedFirst });
                complete = false;
            }

            for (let offset = limit; complete && offset < total; offset += limit) {
                if (offset + limit > options.maxWindow) {
                    ctx.log.warn("sbazar: total is past the API window", { total, window: options.maxWindow });
                    complete = false;
                    break;
                }

                const page = await fetchSearch(sbazarSearchUrl({ query, options, offset }), ctx);
                requests++;
                refused += page.refused;
                examined += page.sent;
                reached = offset + page.sent;
                let repeated = 0;

                for (const row of page.rows) {
                    if (rows.has(row.id)) {
                        repeated++;
                    } else {
                        rows.set(row.id, row);
                    }
                }

                if (repeated > 0) {
                    ctx.log.warn("sbazar: a page repeated ids already read", { offset, repeated });
                    complete = false;
                }

                if (page.total !== total) {
                    ctx.log.warn("sbazar: pagination.total moved during the walk", { from: total, to: page.total });
                    complete = false;
                }

                if (page.sent !== Math.min(limit, total - offset)) {
                    ctx.log.warn("sbazar: page length differs from the expected rows", { offset, sent: page.sent });
                    complete = false;
                }
            }

            return {
                data: [...rows.values()],
                coverage: {
                    complete: complete && reached === total && refused === 0,
                    totalReported: total,
                    requests,
                    skipped: { row_schema: refused },
                    examined,
                },
            };
        })
);

function itemUrl(id: string, options: SbazarOptions): string {
    return `${options.baseUrl}/api/v1/items/${encodeURIComponent(id)}`;
}

async function readItem(id: string, options: SbazarOptions, ctx: StepContext): Promise<ProbeAnswer> {
    const sourceId = id;

    try {
        const page = await ctx.http.get({
            url: itemUrl(id, options),
            transport: "plain",
            headers: { ...JSON_HEADERS },
        });
        const envelope = sbazarDetailEnvelope.safeParse(parseJsonBody(page.body, ctx.source, "items/<id>"));
        const detail = sbazarDetailSchema.safeParse(envelope.success ? envelope.data.result : undefined);

        if (!detail.success) {
            return { sourceId, state: "unknown", why: `item does not match its schema: ${detail.error.message}` };
        }

        if (String(detail.data.id) !== id) {
            return { sourceId, state: "unknown", why: `the item answer is for id ${detail.data.id}, not ${id}` };
        }

        const reason = detail.data.deactivation_reason;

        if (detail.data.status !== "active" || (reason !== null && reason !== undefined)) {
            return { sourceId, state: "gone", reason: "inactive_status" };
        }

        return { sourceId, state: "alive", listing: detailToListing(detail.data) };
    } catch (error) {
        if (error instanceof FetchHttpError && error.status === 404) {
            return { sourceId, state: "gone", reason: "http_404" };
        }

        if (error instanceof SourceBlockedError) {
            throw error;
        }

        ctx.log.warn("sbazar: item read failed", { id, error: errorText(error) });
        return { sourceId, state: "unknown", why: errorText(error) };
    }
}

/**
 * One item request per id, one after another through the paced client, so the engine's budget is the only limit.
 * An answer for another id proves nothing (unknown). 404 is gone (http_404); a status other than "active" or a deactivation reason is gone (inactive_status). A block
 * stops the loop and leaves every remaining id unknown.
 */
export async function sbazarProbe(
    input: { ids: readonly string[]; controlId: string | null; options: SbazarOptions },
    ctx: StepContext
): Promise<ProbeAnswer[]> {
    const answers: ProbeAnswer[] = [];

    for (const [index, id] of input.ids.entries()) {
        try {
            answers.push(await readItem(id, input.options, ctx));
        } catch (error) {
            const why = `source blocked: ${errorText(error)}`;

            for (const sourceId of input.ids.slice(index)) {
                answers.push({ sourceId, state: "unknown", why });
            }

            break;
        }
    }

    return answers;
}

export async function sbazarDetail(
    input: { id: string; options: SbazarOptions },
    ctx: StepContext
): Promise<ProbeAnswer> {
    try {
        return await readItem(input.id, input.options, ctx);
    } catch (error) {
        return { sourceId: input.id, state: "unknown", why: `source blocked: ${errorText(error)}` };
    }
}
