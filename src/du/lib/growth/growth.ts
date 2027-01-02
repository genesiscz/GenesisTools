import { existsSync, statSync } from "node:fs";
import { parseDuration } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { buildIndex } from "../index/build";
import { freeBytesAt, openIndexDbForRead } from "../index/db";
import { attributeToLeaves, diffIndex, hasColumn, LEAF_SHARE, rankBytes } from "../index/diff";
import { type BuildResult, type DiffRowOut, IndexError } from "../index/types";
import type { GrowthRoot } from "./roots";

const log = logger.child({ component: "du:growth" });

export interface RefreshOptions {
    threads?: number;
    /** List every folder, not only the changed ones. */
    full?: boolean;
    /** Leave a root without a walk state out, instead of listing all of it. */
    incrementalOnly?: boolean;
    /** How old the last full walk may be before this one is full too (default a week). */
    maxFullAgeMs?: number;
    signal?: AbortSignal;
    onRoot?: (root: GrowthRoot) => void;
}

/** Brings the index of every root up to now and records a snapshot of each. One root after the other. */
export async function refreshRoots(roots: GrowthRoot[], options: RefreshOptions = {}): Promise<BuildResult[]> {
    const results: BuildResult[] = [];

    for (const root of roots) {
        options.onRoot?.(root);
        let result: BuildResult;
        try {
            result = await buildIndex({
                db: root.db,
                root: root.path,
                threads: options.threads,
                incremental: {
                    full: options.full,
                    maxFullAgeMs: options.maxFullAgeMs,
                    requireState: options.incrementalOnly,
                },
                // Another reader or the app's own update holds the lock for seconds, a build for a minute.
                lockWaitMs: 60_000,
                signal: options.signal,
            });
        } catch (err) {
            if (!(err instanceof IndexError) || err.code !== "no_state") {
                throw err;
            }

            log.info({ root: root.path }, "growth: the walk state is gone, the root waits for a full walk");
            continue;
        }

        log.debug(
            { root: root.path, walkMs: result.walk_ms, dirs: result.dirs, ...result.incremental },
            "growth: root refreshed"
        );
        results.push(result);
    }

    return results;
}

export interface GrowthRow extends DiffRowOut {
    root: string;
}

export interface GrowthReport {
    /** The oldest of the snapshots the roots were compared with; null when no root has an earlier one. */
    since_ms: number | null;
    now_ms: number;
    free_before: number | null;
    free_now: number;
    /** The roots' change in bytes that no other file shares. Null when no root knows both sides. */
    real_delta: number | null;
    listed_delta: number;
    /** Compared roots without real bytes on one side: `real_delta` does not include them. */
    real_unknown_roots: string[];
    rows: GrowthRow[];
    truncated: boolean;
    /** Roots with a first snapshot only: nothing to compare yet. */
    baseline_only: string[];
}

export interface GrowthOptions {
    /** A duration back from now (`3h`) or an ISO date. The snapshot nearest to it is the start. */
    since: string;
    limit: number;
    minDelta: number;
    now?: () => number;
    /** The volume a root is on; a test stands in for a second disk. */
    volumeOf?: (path: string) => number;
}

interface RootFacts {
    free_bytes: number | null;
    private_bytes: number | null;
}

/** What a snapshot knew about its whole root, and the root's private bytes now. */
function rootFacts(db: string, snapshotId: number): { before: RootFacts; privateNow: number | null } {
    const handle = openIndexDbForRead(db);

    try {
        // `--no-refresh` can read an index that no writer has migrated yet; what it lacks is unknown, never zero.
        const free = hasColumn(handle, "snapshots", "free_bytes") ? "s.free_bytes" : "NULL";
        const priv = hasColumn(handle, "snapshot_dirs", "private_bytes") ? "sd.private_bytes" : "NULL";
        const before = handle
            .query<RootFacts, [number]>(
                `SELECT ${free} AS free_bytes, ${priv} AS private_bytes FROM snapshots s
                 JOIN dirs d ON d.parent_id = 0
                 LEFT JOIN snapshot_dirs sd ON sd.snapshot_id = s.id AND sd.dir_id = d.id
                 WHERE s.id = ?`
            )
            .get(snapshotId);
        const now = handle
            .query<{ private_bytes: number | null }, []>("SELECT private_bytes FROM dirs WHERE parent_id = 0")
            .get();
        return { before: before ?? { free_bytes: null, private_bytes: null }, privateNow: now?.private_bytes ?? null };
    } finally {
        handle.close();
    }
}

export { rankBytes };

/** Drops a folder whose real change one folder inside it already explains; `du index diff` decides that by listed bytes. */
function leafRows(rows: DiffRowOut[]): DiffRowOut[] {
    const byPath = new Map(rows.map((row) => [row.path, row]));
    const real = rows.map((row) => ({ ...row, delta: row.private_delta ?? row.delta }));
    return attributeToLeaves(real).flatMap((row) => byPath.get(row.path) ?? []);
}

function sinceMs(since: string, now: number): number {
    const back = parseDuration(since);
    const at = back !== null && back > 0 ? now - back : Date.parse(since);

    if (!Number.isFinite(at)) {
        throw new IndexError("usage", `--since takes a duration like 3h or 2d, or an ISO date (got "${since}").`);
    }

    return at;
}

/**
 * The snapshot nearest to `at`, never the one the index stands at now. Nearest, not "at or before": with snapshots from
 * eight days ago and from three minutes ago, "since 1h" must not answer for eight days.
 */
function nearestSnapshot(db: string, at: number): number | null {
    const handle = openIndexDbForRead(db);

    try {
        return (
            handle
                .query<{ id: number }, [number]>(
                    `SELECT id FROM snapshots WHERE id != (SELECT MAX(id) FROM scans WHERE status = 'done')
                     ORDER BY ABS(taken_at_ms - ?) LIMIT 1`
                )
                .get(at)?.id ?? null
        );
    } finally {
        handle.close();
    }
}

/** Compares every root's index with its snapshot at `since`. Reads only; `refreshRoots` makes "now" current first. */
export function readGrowth(roots: GrowthRoot[], options: GrowthOptions): GrowthReport {
    const now = (options.now ?? Date.now)();
    const report: GrowthReport = {
        since_ms: null,
        now_ms: now,
        free_before: null,
        free_now: freeBytesAt(roots[0]?.path ?? "/"),
        real_delta: null,
        listed_delta: 0,
        real_unknown_roots: [],
        rows: [],
        truncated: false,
        baseline_only: [],
    };

    const at = sinceMs(options.since, now);
    // Free space is one number per volume, so both readings come from the volume of the first root.
    const volumeOf = options.volumeOf ?? ((path: string) => statSync(path).dev);
    const volume = roots[0] ? volumeOf(roots[0].path) : null;
    let freeSince: number | null = null;

    for (const root of roots) {
        const from = existsSync(root.db) ? nearestSnapshot(root.db, at) : null;

        if (from === null) {
            report.baseline_only.push(root.path);
            continue;
        }

        const diff = diffIndex({
            db: root.db,
            from: String(from),
            minDelta: 0,
            limit: Number.MAX_SAFE_INTEGER,
            attribute: "all",
            withPrivate: true,
            minRank: Math.floor(options.minDelta * LEAF_SHARE),
            now: () => now,
        });

        const { before, privateNow } = rootFacts(root.db, diff.from.snapshot_id);

        if (report.since_ms === null || diff.from.taken_at_ms < report.since_ms) {
            report.since_ms = diff.from.taken_at_ms;
        }

        if (volumeOf(root.path) === volume && (freeSince === null || diff.from.taken_at_ms < freeSince)) {
            freeSince = diff.from.taken_at_ms;
            report.free_before = before.free_bytes;
        }

        if (before.private_bytes !== null && privateNow !== null) {
            report.real_delta = (report.real_delta ?? 0) + (privateNow - before.private_bytes);
        } else {
            report.real_unknown_roots.push(root.path);
        }

        report.listed_delta += diff.total_delta.alloc_bytes;
        report.rows.push(...leafRows(diff.rows).map((row) => ({ ...row, root: root.path })));
    }

    const rows = report.rows.filter((row) => rankBytes(row) >= options.minDelta);
    rows.sort((a, b) => rankBytes(b) - rankBytes(a) || a.path.localeCompare(b.path));
    report.truncated = rows.length > options.limit;
    report.rows = rows.slice(0, options.limit);
    return report;
}
