import { existsSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { statePathFor } from "../index/build";
import { getMeta, openIndexDbForRead } from "../index/db";
import { isUnder } from "../index/store";
import { FULL_WALK_OVERDUE_MS } from "./quiet";
import { type GrowthRoot, growthRoots } from "./roots";

const log = logger.child({ component: "du:growth:dir-states" });

function lastFullWalkMs(db: string): number {
    const handle = openIndexDbForRead(db);

    try {
        return Number(getMeta(handle, "last_full_walk_at_ms") ?? 0);
    } finally {
        handle.close();
    }
}

/**
 * The folder states of the growth roots that cover `paths`, for `listBigFiles({ dirStates })`. A walk that has them
 * lists only the folders that changed or that hold a file of the asked size, so two background tasks do not list the
 * same trees twice.
 *
 * A state misses a small old file that grew in place until the next full walk. So this is for an unattended run that
 * comes back tomorrow, not for a listing a person waits for, and a state whose last full walk is overdue is left out.
 */
export async function dirStatesCovering(
    paths: string[],
    { roots, now = Date.now() }: { roots?: GrowthRoot[]; now?: number } = {}
): Promise<string[]> {
    const states: string[] = [];

    for (const root of roots ?? (await growthRoots())) {
        const state = statePathFor(root.db);

        if (!existsSync(state) || !existsSync(root.db) || !paths.some((path) => isUnder(root.path, path))) {
            continue;
        }

        try {
            if (now - lastFullWalkMs(root.db) < FULL_WALK_OVERDUE_MS) {
                states.push(state);
            }
        } catch (err) {
            log.warn({ err, root: root.path }, "no folder state from this root: the walk lists everything there");
        }
    }

    return states;
}
