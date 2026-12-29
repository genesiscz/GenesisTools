import { existsSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { buildIndex } from "../index/build";
import { freeBytesAt, openIndexDbForRead } from "../index/db";
import { attributeToLeaves, diffIndex } from "../index/diff";
import type { BuildResult, DiffRowOut } from "../index/types";
import type { GrowthRoot } from "./roots";

const log = logger.child({ component: "du:growth" });

export interface RefreshOptions {
    threads?: number;
    /** List every folder, not only the changed ones. */
    full?: boolean;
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
        const result = await buildIndex({
            db: root.db,
            root: root.path,
            threads: options.threads,
            incremental: { full: options.full, maxFullAgeMs: options.maxFullAgeMs },
            // Another reader or the app's own update holds the lock for seconds, a build for a minute.
            lockWaitMs: 60_000,
            signal: options.signal,
        });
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
    rows: GrowthRow[];
    truncated: boolean;
    /** Roots with a first snapshot only: nothing to compare yet. */
    baseline_only: string[];
}

export interface GrowthOptions {
    /** A duration back from now (`3h`), an ISO date. The newest snapshot at or before it is the start. */
    since: string;
    limit: number;
    minDelta: number;
    now?: () => number;
}

interface RootFacts {
    free_bytes: number | null;
    private_bytes: number | null;
}

/** What a snapshot knew about its whole root, and the root's private bytes now. */
function rootFacts(db: string, snapshotId: number): { before: RootFacts; privateNow: number | null } {
    const handle = openIndexDbForRead(db);

    try {
        const before = handle
            .query<RootFacts, [number]>(
                `SELECT s.free_bytes, sd.private_bytes FROM snapshots s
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

/** Real bytes decide; a row whose private side is unknown ranks by what `du` would list. */
export function rankBytes(row: Pick<DiffRowOut, "delta" | "private_delta">): number {
    return Math.abs(row.private_delta ?? row.delta);
}

/** Drops a folder whose real change one folder inside it already explains; `du index diff` decides that by listed bytes. */
function leafRows(rows: DiffRowOut[]): DiffRowOut[] {
    const byPath = new Map(rows.map((row) => [row.path, row]));
    const real = rows.map((row) => ({ ...row, delta: row.private_delta ?? row.delta }));
    return attributeToLeaves(real).flatMap((row) => byPath.get(row.path) ?? []);
}

function snapshotCount(db: string): number {
    const handle = openIndexDbForRead(db);

    try {
        return handle.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM snapshots").get()?.n ?? 0;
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
        rows: [],
        truncated: false,
        baseline_only: [],
    };

    for (const root of roots) {
        if (!existsSync(root.db) || snapshotCount(root.db) === 0) {
            report.baseline_only.push(root.path);
            continue;
        }

        const diff = diffIndex({
            db: root.db,
            from: options.since,
            minDelta: 0,
            limit: Number.MAX_SAFE_INTEGER,
            attribute: "all",
            withPrivate: true,
            now: () => now,
        });

        // The walk that just ran is also the only one: it was compared with itself.
        if (diff.from.scan_id === diff.to.scan_id) {
            report.baseline_only.push(root.path);
            continue;
        }

        const { before, privateNow } = rootFacts(root.db, diff.from.snapshot_id);

        if (report.since_ms === null || diff.from.taken_at_ms < report.since_ms) {
            report.since_ms = diff.from.taken_at_ms;
            report.free_before = before.free_bytes;
        }

        if (before.private_bytes !== null && privateNow !== null) {
            report.real_delta = (report.real_delta ?? 0) + (privateNow - before.private_bytes);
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
