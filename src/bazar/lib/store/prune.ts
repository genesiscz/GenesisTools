import { existsSync, unlinkSync } from "node:fs";
import { basename } from "node:path";
import type { Sql } from "@app/bazar/lib/store/db";
import { snapshotsRoot } from "@app/bazar/lib/store/snapshots";
import { isInsideDir } from "@genesiscz/utils/fs/canonical";
import { logger } from "@genesiscz/utils/logger";

const log = logger.child({ component: "bazar:prune" });

export interface SnapshotFile {
    runId: number;
    startedAt: string;
    path: string;
}

export interface PrunePlan {
    keep: SnapshotFile[];
    remove: SnapshotFile[];
}

const DAY_MS = 86_400_000;

/**
 * Pure. Every snapshot younger than keepAllDays stays. Between keepAllDays and keepDailyDays the first snapshot of
 * each calendar day (UTC) stays. Older ones go. A missing or invalid start time keeps the file, because a wrong
 * delete cannot be undone.
 */
export function planPrune(input: {
    files: readonly SnapshotFile[];
    now: Date;
    keepAllDays: number;
    keepDailyDays: number;
}): PrunePlan {
    const keep: SnapshotFile[] = [];
    const remove: SnapshotFile[] = [];
    const daysKept = new Set<string>();
    const sorted = [...input.files].sort((a, b) => a.runId - b.runId);

    for (const file of sorted) {
        const started = Date.parse(file.startedAt);

        if (Number.isNaN(started)) {
            keep.push(file);
            continue;
        }

        const ageDays = (input.now.getTime() - started) / DAY_MS;

        if (ageDays < input.keepAllDays) {
            keep.push(file);
            continue;
        }

        const day = new Date(started).toISOString().slice(0, 10);

        if (ageDays < input.keepDailyDays && !daysKept.has(day)) {
            daysKept.add(day);
            keep.push(file);
            continue;
        }

        remove.push(file);
    }

    return { keep, remove };
}

export function listSnapshotFiles(sql: Sql): SnapshotFile[] {
    return sql
        .query<{ id: number; started_at: string; snapshot_path: string }, []>(
            "SELECT id, started_at, snapshot_path FROM runs WHERE snapshot_path IS NOT NULL ORDER BY id"
        )
        .all()
        .map((row) => ({ runId: row.id, startedAt: row.started_at, path: row.snapshot_path }));
}

export interface PruneResult {
    removed: number;
    missing: number;
    /** The path is not a run snapshot under the snapshot root: never deleted, the column stays. */
    refused: number;
    /** The delete threw: logged, the column stays, so the next prune tries again. */
    failed: number;
}

/**
 * Deletes the planned files and clears their runs.snapshot_path. A file already gone only clears the column. The path
 * comes from the database, so a file is deleted only when it is `run-<runId>.json.zst` under the snapshot root.
 */
export function applyPrune(sql: Sql, plan: PrunePlan, options: { root?: string } = {}): PruneResult {
    const result: PruneResult = { removed: 0, missing: 0, refused: 0, failed: 0 };
    const root = options.root ?? snapshotsRoot();
    const clear = sql.query<never, [number]>("UPDATE runs SET snapshot_path = NULL WHERE id = ?");

    for (const file of plan.remove) {
        if (basename(file.path) !== `run-${file.runId}.json.zst` || !isInsideDir(root, file.path)) {
            log.warn(
                { runId: file.runId, path: file.path, root },
                "prune refused a snapshot path outside the snapshot root"
            );
            result.refused++;
            continue;
        }

        if (!existsSync(file.path)) {
            result.missing++;
            clear.run(file.runId);
            continue;
        }

        try {
            unlinkSync(file.path);
        } catch (err) {
            log.warn({ err, runId: file.runId, path: file.path }, "prune could not delete a snapshot");
            result.failed++;
            continue;
        }

        result.removed++;
        clear.run(file.runId);
    }

    return result;
}
