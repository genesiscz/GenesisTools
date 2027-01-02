#!/usr/bin/env bun
// The `du-growth-snapshot` task (`tools du growth schedule --on`). It is off until someone turns it on.
// `tools daemon` starts it at background priority and holds it by the user's power rules; this script adds what the
// daemon does not know: whether somebody sits at the Mac, how busy it is, and how old the last snapshot is.

import { existsSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { logger, out } from "@genesiscz/utils/logger";
import { awayFromDesk, readDeskPresence } from "@genesiscz/utils/macos/desk-presence";
import { statePathFor } from "../index/build";
import { getMeta, openIndexDbForRead } from "../index/db";
import { refreshRoots } from "./growth";
import { combinedAges, decideQuietRun, planRefresh, type RootAges } from "./quiet";
import { type GrowthRoot, growthRoots } from "./roots";

const log = logger.child({ component: "du:growth:daemon" });
const IDLE_MINUTES = 10;
/** Two walkers keep the disk queue short; the walk takes about twice as long as in front of a user. */
const BACKGROUND_THREADS = 2;

function rootAges(root: GrowthRoot, now: number): RootAges {
    if (!existsSync(root.db)) {
        return { snapshotAgeMs: null, fullWalkAgeMs: null };
    }

    const db = openIndexDbForRead(root.db);

    try {
        const last = db.query<{ at: number | null }, []>("SELECT MAX(taken_at_ms) AS at FROM snapshots").get()?.at;
        const full = getMeta(db, "last_full_walk_at_ms");
        return { snapshotAgeMs: last ? now - last : null, fullWalkAgeMs: full ? now - Number(full) : null };
    } finally {
        db.close();
    }
}

async function main(): Promise<void> {
    const roots = await growthRoots();
    const now = Date.now();
    const ages = roots.map((root) => rootAges(root, now));
    const input = {
        away: awayFromDesk(await readDeskPresence(), IDLE_MINUTES, { unknown: "here" }),
        loadPerCore: loadavg()[1] / availableParallelism(),
        ...combinedAges(ages),
    };
    const decision = decideQuietRun(input);
    log.info({ ...input, ...decision }, "growth: background snapshot decision");

    if (!decision.run) {
        out.println(`Skipped: ${decision.reason}.`);
        return;
    }

    // Only the roots whose own full walk is due pay for one.
    const plan = planRefresh(
        roots.map((root, index) => ({
            root,
            fullWalkAgeMs: ages[index].fullWalkAgeMs,
            hasState: existsSync(statePathFor(root.db)),
        })),
        decision
    );

    if (plan.skipped.length > 0) {
        log.info(
            { roots: plan.skipped.map((root) => root.path) },
            "growth: roots without walk state wait for a full walk"
        );
    }

    const results = [
        ...(await refreshRoots(plan.full, { threads: BACKGROUND_THREADS, full: true })),
        // A full walk in the middle of someone's work is exactly what this task must not start.
        ...(await refreshRoots(plan.incremental, {
            threads: BACKGROUND_THREADS,
            maxFullAgeMs: Number.POSITIVE_INFINITY,
            incrementalOnly: true,
        })),
    ];
    const seconds = results.reduce((sum, result) => sum + result.elapsed_ms, 0) / 1000;
    out.println(`Snapshot of ${results.length} roots in ${seconds.toFixed(0)} s: ${decision.reason}.`);
}

await main();
