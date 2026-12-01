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
    markedMissing: number;
}

/**
 * One BEGIN IMMEDIATE transaction per read. A seeding read (the query has no complete read yet) stores rows with
 * seeded = 1 and writes no created event. Only a CompleteRead reaches markMissing: the type is the guard.
 */
export function applyRead(input: {
    sql: Sql;
    runId: number;
    at: string;
    source: Source;
    query: QueryRow;
    read: SourceRead;
    /** Listing ids seen by any read of this run so far; this read adds to it. */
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
            error: "error" in read ? read.error : null,
            started_at: read.startedAt,
            finished_at: read.finishedAt,
        });

        const result: ApplyReadResult = {
            seeding,
            seenIds: [],
            newIds: [],
            editedIds: [],
            events: 0,
            markedMissing: 0,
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

        if (read.complete) {
            if (seeding) {
                markQuerySeeded(sql, query.id, runId);
            }

            const missing = markMissing(tx, read, input.seen);
            result.markedMissing = missing.marked;
            result.events += missing.events;
        }

        return result;
    });
}
