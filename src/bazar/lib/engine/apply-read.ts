import { markMissing } from "@app/bazar/lib/engine/gone";
import { applyObservation, type ReadTx } from "@app/bazar/lib/engine/observe";
import type { SourceRead } from "@app/bazar/lib/pipeline/read";
import type { Source } from "@app/bazar/lib/sources/types";
import { immediate, type Sql } from "@app/bazar/lib/store/db";
import { insertEvent } from "@app/bazar/lib/store/events";
import { toJson } from "@app/bazar/lib/store/json";
import { getListingBySourceId, insertListing, linkQuery, observedColumns } from "@app/bazar/lib/store/listings";
import { insertRead, markQuerySeeded } from "@app/bazar/lib/store/runs";
import type { QueryRow } from "@app/bazar/lib/store/schema";

export interface ApplyReadResult {
    seeding: boolean;
    seenIds: number[];
    newIds: number[];
    editedIds: number[];
    events: number;
}

/**
 * One BEGIN IMMEDIATE transaction per read. A seeding read (the query has no complete read yet) stores rows with
 * seeded = 1 and writes no created event. Absence is not applied here: the run calls applyAbsence for every read
 * after all reads of the run have recorded what they saw, so a listing another query still returns is never missing.
 */
export function applyRead(input: {
    sql: Sql;
    runId: number;
    at: string;
    source: Source;
    query: QueryRow;
    read: SourceRead;
    /** ROW_SHARE_GUARD when the row-share guard downgraded the read; stored as the read's error. */
    guard?: string | null;
    /** Listing ids any read of this run saw, refused rows with a readable id included; this read adds to it. */
    seen: Set<number>;
}): ApplyReadResult {
    const { sql, runId, at, source, query, read } = input;
    const seeding = query.seeded_run_id === null;
    const tx: ReadTx = { sql, runId, at, source, queryId: query.id };

    return immediate(sql, () => {
        insertRead(sql, {
            run_id: runId,
            query_id: query.id,
            source: source.id,
            route: read.route,
            depth: read.depth,
            status: read.status,
            complete: read.complete ? 1 : 0,
            total_reported: read.coverage.totalReported,
            rows_seen: read.listings.length,
            requests: read.coverage.requests,
            skipped_json: toJson(read.coverage.skipped),
            error: "error" in read ? read.error : (input.guard ?? null),
            started_at: read.startedAt,
            finished_at: read.finishedAt,
        });

        const result: ApplyReadResult = {
            seeding,
            seenIds: [],
            newIds: [],
            editedIds: [],
            events: 0,
        };

        for (const raw of read.listings) {
            const prev = getListingBySourceId(sql, source.id, raw.sourceId);
            let listingId: number;

            if (prev) {
                const observed = applyObservation(tx, prev, raw);
                listingId = observed.listingId;
                result.events += observed.events;

                if (observed.edited) {
                    result.editedIds.push(listingId);
                }
            } else {
                listingId = insertListing(sql, {
                    source: source.id,
                    sourceId: raw.sourceId,
                    columns: observedColumns(raw),
                    runId,
                    at,
                    seeded: seeding,
                });
                result.newIds.push(listingId);

                if (!seeding) {
                    const id = insertEvent(sql, {
                        runId,
                        at,
                        listingId,
                        kind: "created",
                        new: { price: raw.price, title: raw.title },
                    });
                    result.events += id === null ? 0 : 1;
                }
            }

            linkQuery(sql, { listingId, queryId: query.id, runId });
            input.seen.add(listingId);
            result.seenIds.push(listingId);
        }

        // A refused row is still on the page: no new fields for it, and the absence pass must not take it for gone.
        for (const sourceId of read.complete ? (read.refusedIds ?? []) : []) {
            const prev = getListingBySourceId(sql, source.id, sourceId);

            if (prev) {
                input.seen.add(prev.id);
            }
        }

        if (read.complete && seeding) {
            markQuerySeeded(sql, query.id, runId);
        }

        return result;
    });
}

/**
 * The second pass of a run: a complete read marks the listings of its query that no read of the run saw. Only a
 * CompleteRead reaches markMissing: the type is the guard. One BEGIN IMMEDIATE transaction per read.
 */
export function applyAbsence(input: {
    sql: Sql;
    runId: number;
    at: string;
    source: Source;
    query: QueryRow;
    read: SourceRead;
    /** Listing ids seen by every read of this run. */
    seen: ReadonlySet<number>;
}): { markedMissing: number; events: number } {
    const { sql, read } = input;

    if (!read.complete) {
        return { markedMissing: 0, events: 0 };
    }

    const tx: ReadTx = { sql, runId: input.runId, at: input.at, source: input.source, queryId: input.query.id };
    return immediate(sql, () => {
        const missing = markMissing(tx, read, input.seen);
        return { markedMissing: missing.marked, events: missing.events };
    });
}
