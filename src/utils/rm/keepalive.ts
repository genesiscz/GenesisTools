import { spawnToolDetached } from "@genesiscz/utils/cli";
import { keepFromTmpCleaner, type TmpCleanerRefresh } from "@genesiscz/utils/fs/tmp-cleaner";
import { logger } from "@genesiscz/utils/logger";
import { freshMeasurement, loadRmMeasurementOf, needsFreeable } from "./measure";
import { asideJournals } from "./pending-aside";
import { listRmRequests, type RmRequest, rmRequestsDir } from "./requests";
import { defaultTrashPaths, isRestorableBatch, listBatches, type TrashPaths } from "./trash";

export interface RmKeepaliveResult extends TmpCleanerRefresh {
    /** Pending requests (and aside runs that have not saved theirs) whose aside copies were walked. */
    requests: number;
    /** Trash batches `tools rm restore` can still bring back whose items were walked. */
    batches: number;
}

export interface RmKeepaliveOptions {
    requestsDir?: string;
    trashPaths?: TrashPaths;
    now?: Date;
    /** Starts one measurement pass over these requests; a test with its own folder passes its own. */
    startMeasurement?: (ids: string[]) => void;
}

/** A pending delete request with a path that has no fresh size, or a fresh size whose scan is still due. */
function wantsMeasurement(request: RmRequest, requestsDir: string, now: number): boolean {
    return request.targets.some((target) => {
        const own = loadRmMeasurementOf(request.id, target, requestsDir);
        const fresh = freshMeasurement(own ? { requestId: request.id, items: [own] } : null, target);
        return !fresh || needsFreeable(fresh, now);
    });
}

/** One process for all of them, so the scans run one after another. */
function spawnMeasurement(ids: string[]): void {
    const pid = spawnToolDetached(["rm", "measure", ...ids], { reparent: true });
    logger.debug({ pid, ids }, "rm: measurement pass started for waiting requests");
}

/**
 * The daily keepalive against macOS tmp_cleaner, which deletes a file in /tmp once all its times are older than 3
 * days: refreshes the files of every aside copy a pending request still waits on (a person may take days) and of every
 * trash batch `tools rm restore` can still bring back (`isRestorableBatch`: in its grace period, incomplete, or failed,
 * the last two restorable for good). A decided request and a drained batch past its grace are left alone. Stat and
 * utimes only. The daily pass (`compress/daily-pass.ts`) runs it. It then starts one background `tools rm measure`
 * for the pending requests that still miss a size or what a delete frees.
 */
export function refreshWaitingRmData(options: RmKeepaliveOptions = {}): RmKeepaliveResult {
    const started = Date.now();
    const now = options.now ?? new Date();
    const requestsDir = options.requestsDir ?? rmRequestsDir();
    const result: RmKeepaliveResult = { requests: 0, batches: 0, files: 0, fresh: 0, emptyDirs: 0, failed: 0 };
    const add = (refresh: TmpCleanerRefresh): void => {
        result.files += refresh.files;
        result.fresh += refresh.fresh;
        result.emptyDirs += refresh.emptyDirs;
        result.failed += refresh.failed;
    };
    const drafts = asideJournals(requestsDir).flatMap((journal): RmRequest[] => (journal.draft ? [journal.draft] : []));
    const pending = listRmRequests({ dir: requestsDir, now });

    for (const request of [...pending, ...drafts]) {
        const stored = request.targets.flatMap((target) => (target.stored ? [target.stored] : []));

        if (stored.length === 0) {
            continue;
        }

        result.requests++;

        for (const path of stored) {
            add(keepFromTmpCleaner(path, now));
        }
    }

    for (const batch of listBatches(options.trashPaths ?? defaultTrashPaths())) {
        if (!isRestorableBatch(batch, now.getTime())) {
            continue;
        }

        result.batches++;

        for (const item of batch.items) {
            add(keepFromTmpCleaner(item.stored, now));
        }
    }

    // A folder of its own is not the one the spawned `tools rm` reads.
    const start = options.startMeasurement ?? (options.requestsDir === undefined ? spawnMeasurement : undefined);
    const due = start
        ? pending.filter(
              (r) => r.status === "pending" && r.kind === "delete" && wantsMeasurement(r, requestsDir, now.getTime())
          )
        : [];

    if (start && due.length > 0) {
        start(due.map((request) => request.id));
    }

    logger.info(
        { ...result, ms: Date.now() - started },
        `rm: keepalive refreshed ${result.files} file(s) of ${result.requests} pending request(s) and ${result.batches} trash batch(es) against macOS tmp_cleaner`
    );
    return result;
}
