import type { SQLQueryBindings } from "bun:sqlite";
import { applyObservation, type ReadTx } from "@app/bazar/lib/engine/observe";
import type { StepContext } from "@app/bazar/lib/pipeline/define";
import type { CompleteRead } from "@app/bazar/lib/pipeline/read";
import type { GoneReason, Source } from "@app/bazar/lib/sources/types";
import { immediate, type Sql } from "@app/bazar/lib/store/db";
import { insertEvent } from "@app/bazar/lib/store/events";
import {
    getListing,
    getListingBySourceId,
    liveListingsOfQuery,
    markProbed,
    rowPrice,
    setListingState,
} from "@app/bazar/lib/store/listings";
import type { ListingRow } from "@app/bazar/lib/store/schema";
import { logger } from "@genesiscz/utils/logger";

const log = logger.child({ component: "bazar:gone" });

/** A bazaar ad is removed; a shop SKU is delisted (G5). Never "sold" unless the source has a sold flag. */
export function goneKind(source: Source): "removed" | "delisted" {
    return source.lifecycle === "stock" ? "delisted" : "removed";
}

/**
 * Marks a listing gone and writes its removed or delisted event. A listing that is already gone keeps its recorded
 * removal (gone_at and reason): repost matching reads that time.
 */
export function markGone(tx: Omit<ReadTx, "queryId">, listing: ListingRow, reason: GoneReason): boolean {
    if (listing.state === "gone") {
        return false;
    }

    setListingState(tx.sql, { id: listing.id, state: "gone", runId: tx.runId, at: tx.at, goneReason: reason });
    const id = insertEvent(tx.sql, {
        runId: tx.runId,
        at: tx.at,
        listingId: listing.id,
        kind: goneKind(tx.source),
        old: { price: rowPrice(listing), firstSeenAt: listing.first_seen_at },
        new: { reason },
    });
    return id !== null;
}

/**
 * Takes the complete type: a PartialRead or FailedRead does not compile here. An active listing of this query that
 * this read did not return and no other read of the run saw becomes missing (no event). A shop SKU absent from two
 * complete reads in a row is delisted. A bazaar ad is never removed by absence: only a probe answer "gone" removes it.
 */
export function markMissing(
    tx: ReadTx,
    read: CompleteRead,
    seen: ReadonlySet<number>
): { marked: number; events: number } {
    const authoritative = tx.source.lifecycle === "stock";
    const result = { marked: 0, events: 0 };

    if (read.source !== tx.source.id) {
        throw new Error(`markMissing: read of ${read.source} applied to source ${tx.source.id}`);
    }

    for (const listing of liveListingsOfQuery(tx.sql, tx.queryId)) {
        if (seen.has(listing.id)) {
            continue;
        }

        setListingState(tx.sql, { id: listing.id, state: "missing", runId: tx.runId, at: tx.at });
        result.marked++;

        if (authoritative && listing.absent_reads + 1 >= 2) {
            const fresh = getListing(tx.sql, listing.id) ?? listing;
            result.events += markGone(tx, fresh, "not_listed") ? 1 : 0;
        }
    }

    return result;
}

export interface ConfirmStats {
    source: string;
    asked: number;
    gone: number;
    alive: number;
    unknown: number;
    events: number;
    error: string | null;
    /** Listing ids an alive answer refreshed: reclassify them before notifications read their class. */
    refreshedIds: number[];
}

/** Two passes of one source in one run, as one entry: the counts add up, the first error stays. */
export function mergeConfirmStats(a: ConfirmStats, b: ConfirmStats): ConfirmStats {
    return {
        source: a.source,
        asked: a.asked + b.asked,
        gone: a.gone + b.gone,
        alive: a.alive + b.alive,
        unknown: a.unknown + b.unknown,
        events: a.events + b.events,
        error: a.error ?? b.error,
        refreshedIds: [...a.refreshedIds, ...b.refreshedIds],
    };
}

/**
 * Probes, within budget, the missing listings of one source (target classes first, then the never probed and the
 * longest unprobed, then the longest missing). Every asked listing records the attempt, an unknown answer too, so an
 * inconclusive listing does not take the whole budget run after run. A
 * bulkProbe source spends what is left of the budget on active target-class listings (the longest unprobed first), so a
 * disappearing Pro is known within a few runs. The budget bounds every id asked.
 * gone writes removed or delisted; alive returns the listing to active and applies the observed fields; unknown
 * changes nothing. A probe that throws changes nothing.
 */
export async function confirmMissing(
    input: {
        sql: Sql;
        source: Source;
        runId: number;
        at: string;
        budget: number;
        profile: string;
        targets: readonly string[];
        options: unknown;
        controlId: string | null;
        /** `missing`: only missing listings; `active`: only a bulkProbe source's active fill; absent: both. */
        phase?: "missing" | "active";
        /** The active fill leaves out a listing probed at or after this time: this run asked it already. */
        notProbedSince?: string;
    },
    ctx: StepContext
): Promise<ConfirmStats> {
    const { sql, source } = input;
    const stats: ConfirmStats = {
        source: source.id,
        asked: 0,
        gone: 0,
        alive: 0,
        unknown: 0,
        events: 0,
        error: null,
        refreshedIds: [],
    };
    const budget = Math.max(0, input.budget);
    const targetMarks = input.targets.map(() => "?").join(", ") || "''";
    const missing: string[] =
        input.phase === "active"
            ? []
            : sql
                  .query<{ source_id: string }, SQLQueryBindings[]>(
                      `SELECT l.source_id FROM listings l
             LEFT JOIN listing_class lc ON lc.listing_id = l.id AND lc.profile = ?
             WHERE l.source = ? AND l.state = 'missing'
             ORDER BY (lc.class IN (${targetMarks})) DESC, l.last_probed_at IS NOT NULL, l.last_probed_at ASC,
                l.missing_since_run ASC, l.id ASC
             LIMIT ?`
                  )
                  .all(input.profile, source.id, ...input.targets, budget)
                  .map((r) => r.source_id);
    const ids = new Set(missing);

    if (input.phase !== "missing" && source.facts.bulkProbe && input.targets.length > 0 && ids.size < budget) {
        const since = input.notProbedSince ?? null;
        const active = sql
            .query<{ source_id: string }, SQLQueryBindings[]>(
                `SELECT l.source_id FROM listings l
                 JOIN listing_class lc ON lc.listing_id = l.id AND lc.profile = ?
                 WHERE l.source = ? AND l.state = 'active' AND lc.class IN (${targetMarks})
                 AND (? IS NULL OR l.last_probed_at IS NULL OR l.last_probed_at < ?)
                 ORDER BY l.last_probed_at IS NOT NULL, l.last_probed_at ASC, l.id ASC
                 LIMIT ?`
            )
            .all(input.profile, source.id, ...input.targets, since, since, budget - ids.size);

        for (const row of active) {
            ids.add(row.source_id);
        }
    }

    if (ids.size === 0) {
        return stats;
    }

    stats.asked = ids.size;
    let answers: Awaited<ReturnType<Source["probe"]>>;

    try {
        answers = await source.probe({ ids: [...ids], controlId: input.controlId, options: input.options }, ctx);
    } catch (err) {
        stats.error = err instanceof Error ? err.message : String(err);
        log.warn({ err, source: source.id, asked: ids.size }, "probe failed; no listing state changed");
        return stats;
    }

    const tx = { sql, runId: input.runId, at: input.at, source };
    immediate(sql, () => {
        markProbed(sql, { source: source.id, sourceIds: [...ids], at: input.at });

        for (const answer of answers) {
            if (!ids.has(answer.sourceId)) {
                continue;
            }

            const listing = getListingBySourceId(sql, source.id, answer.sourceId);

            if (!listing || listing.state === "gone") {
                continue;
            }

            if (answer.state === "gone") {
                stats.gone++;
                stats.events += markGone(tx, listing, answer.reason) ? 1 : 0;
                continue;
            }

            if (answer.state === "unknown") {
                stats.unknown++;
                continue;
            }

            stats.alive++;

            if (answer.listing) {
                stats.events += applyObservation(tx, listing, answer.listing).events;
                stats.refreshedIds.push(listing.id);
            }

            setListingState(sql, { id: listing.id, state: "active", runId: input.runId, at: input.at });
        }
    });

    log.debug({ ...stats }, "confirmMissing finished");
    return stats;
}
