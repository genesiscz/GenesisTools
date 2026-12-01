import { diffListing, mergeObserved } from "@app/bazar/lib/engine/diff";
import type { Source } from "@app/bazar/lib/sources/types";
import type { Sql } from "@app/bazar/lib/store/db";
import { insertEvent } from "@app/bazar/lib/store/events";
import { markSeen, updateObserved } from "@app/bazar/lib/store/listings";
import type { ListingRow } from "@app/bazar/lib/store/schema";
import type { RawListing } from "@app/bazar/lib/types";

/** One read being applied: the run, its time, the source and the query row. */
export interface ReadTx {
    sql: Sql;
    runId: number;
    at: string;
    source: Source;
    queryId: number;
}

export interface ObservationResult {
    listingId: number;
    isNew: boolean;
    edited: boolean;
    events: number;
}

/** Updates a known listing from a new observation and writes its events. Used by reads, probes and details. */
export function applyObservation(tx: Omit<ReadTx, "queryId">, prev: ListingRow, raw: RawListing): ObservationResult {
    const drafts = diffListing(prev, raw);
    const columns = mergeObserved(prev, raw);
    let events = 0;

    if (prev.state === "gone") {
        const id = insertEvent(tx.sql, {
            runId: tx.runId,
            at: tx.at,
            listingId: prev.id,
            kind: "relisted",
            old: { goneAt: prev.gone_at, reason: prev.gone_reason },
            new: { price: raw.price },
        });
        events += id === null ? 0 : 1;
    }

    updateObserved(tx.sql, prev.id, columns);
    markSeen(tx.sql, { id: prev.id, runId: tx.runId, at: tx.at });

    for (const draft of drafts) {
        const id = insertEvent(tx.sql, { runId: tx.runId, at: tx.at, listingId: prev.id, ...draft });
        events += id === null ? 0 : 1;
    }

    return { listingId: prev.id, isNew: false, edited: drafts.some((d) => d.kind === "edited"), events };
}
