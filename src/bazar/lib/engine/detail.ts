import { markGone } from "@app/bazar/lib/engine/gone";
import { applyObservation } from "@app/bazar/lib/engine/observe";
import type { StepContext } from "@app/bazar/lib/pipeline/define";
import type { Source } from "@app/bazar/lib/sources/types";
import { immediate, type Sql } from "@app/bazar/lib/store/db";
import { getListingBySourceId } from "@app/bazar/lib/store/listings";
import { logger } from "@genesiscz/utils/logger";

const log = logger.child({ component: "bazar:detail" });

export interface DetailStats {
    asked: number;
    fetched: number;
    gone: number;
    unknown: number;
    failed: number;
    /** Listing ids whose text was refreshed: reclassify them with cause detail_fetched. */
    refreshedIds: number[];
}

/** Fetches the full text of listings one by one (paced by ctx.http), applying each answer in its own transaction. */
export async function fetchDetails(
    input: {
        sql: Sql;
        source: Source;
        runId: number;
        at: () => string;
        /** The stored url goes along: a shop source (Datart) fetches its detail by url. */
        targets: ReadonlyArray<{ sourceId: string; url: string | null }>;
        options: unknown;
    },
    ctx: StepContext
): Promise<DetailStats> {
    const stats: DetailStats = { asked: 0, fetched: 0, gone: 0, unknown: 0, failed: 0, refreshedIds: [] };

    for (const { sourceId, url } of input.targets) {
        if (ctx.signal.aborted) {
            break;
        }

        stats.asked++;
        let answer: Awaited<ReturnType<Source["detail"]>>;

        try {
            answer = await input.source.detail({ id: sourceId, url, options: input.options }, ctx);
        } catch (err) {
            stats.failed++;
            log.warn({ err, source: input.source.id, sourceId }, "detail fetch failed; stopping this source's details");
            break;
        }

        const tx = { sql: input.sql, runId: input.runId, at: input.at(), source: input.source };
        immediate(input.sql, () => {
            const listing = getListingBySourceId(input.sql, input.source.id, sourceId);

            if (!listing) {
                return;
            }

            if (answer.state === "gone") {
                stats.gone += markGone(tx, listing, answer.reason) ? 1 : 0;
                return;
            }

            if (answer.state === "unknown" || !answer.listing) {
                stats.unknown++;
                return;
            }

            applyObservation(tx, listing, answer.listing);
            stats.fetched++;
            stats.refreshedIds.push(listing.id);
        });
    }

    return stats;
}
