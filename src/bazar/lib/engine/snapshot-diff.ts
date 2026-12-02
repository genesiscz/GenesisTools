import type { RunSnapshot, SnapshotRead } from "@app/bazar/lib/store/snapshots";
import type { Price } from "@app/bazar/lib/types";

export interface SnapshotQueryDiff {
    queryKey: string;
    added: string[];
    removed: string[];
    priceChanged: Array<{ sourceId: string; from: Price; to: Price }>;
}

export type SnapshotDiff =
    | {
          ok: true;
          source: string;
          fromRun: number;
          toRun: number;
          queries: SnapshotQueryDiff[];
          /** Query keys read in only one of the two runs: their membership was not compared. */
          unmatched: { from: string[]; to: string[] };
      }
    | { ok: false; reason: string };

function readsOf(snapshot: RunSnapshot, source: string): SnapshotRead[] {
    return snapshot.reads.filter((r) => r.source === source);
}

function usable(read: SnapshotRead): boolean {
    return read.status === "ok" && read.complete && read.depth === "full";
}

/**
 * G6: membership of one source between two run snapshots, per query. Refused when a read of either run is not
 * complete and full, because absence from such a read proves nothing, and when the runs share no query, because
 * then nothing was compared. Queries read in only one run are named in unmatched.
 */
export function diffSnapshots(input: { from: RunSnapshot; to: RunSnapshot; source: string }): SnapshotDiff {
    const before = readsOf(input.from, input.source);
    const after = readsOf(input.to, input.source);

    if (before.length === 0 || after.length === 0) {
        return {
            ok: false,
            reason: `run ${before.length === 0 ? input.from.run.id : input.to.run.id} has no read of ${input.source}`,
        };
    }

    const bad = [...before, ...after].find((r) => !usable(r));

    if (bad) {
        return {
            ok: false,
            reason: `a read of ${input.source} (query ${bad.queryKey}) was ${bad.status}/${bad.depth}, not complete and full`,
        };
    }

    const queries: SnapshotQueryDiff[] = [];
    const beforeByKey = new Map(before.map((r) => [r.queryKey, r]));
    const afterKeys = new Set(after.map((r) => r.queryKey));

    for (const a of after) {
        const b = beforeByKey.get(a.queryKey);

        if (!b) {
            continue;
        }

        const old = new Map(b.listings.map((l) => [l.sourceId, l]));
        const next = new Map(a.listings.map((l) => [l.sourceId, l]));
        const priceChanged: SnapshotQueryDiff["priceChanged"] = [];

        for (const [id, listing] of next) {
            const prev = old.get(id);

            if (
                prev &&
                prev.price.kind === "exact" &&
                listing.price.kind === "exact" &&
                prev.price.czk !== listing.price.czk
            ) {
                priceChanged.push({ sourceId: id, from: prev.price, to: listing.price });
            }
        }

        queries.push({
            queryKey: a.queryKey,
            added: [...next.keys()].filter((id) => !old.has(id)),
            removed: [...old.keys()].filter((id) => !next.has(id)),
            priceChanged,
        });
    }

    if (queries.length === 0) {
        return {
            ok: false,
            reason: `runs ${input.from.run.id} and ${input.to.run.id} read no query of ${input.source} in common`,
        };
    }

    const unmatched = {
        from: before.filter((b) => !afterKeys.has(b.queryKey)).map((b) => b.queryKey),
        to: after.filter((a) => !beforeByKey.has(a.queryKey)).map((a) => a.queryKey),
    };
    return { ok: true, source: input.source, fromRun: input.from.run.id, toRun: input.to.run.id, queries, unmatched };
}
