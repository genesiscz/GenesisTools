import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getTask } from "@app/daemon/lib/config";
import { registerTask, unregisterTask } from "@app/daemon/lib/register";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { getMainRepoRootSync } from "@genesiscz/utils/git/worktree";
import { bunProgram } from "@genesiscz/utils/process/program-on-path";
import { escapeShellArg } from "@genesiscz/utils/string";
import type { ScheduleStatus } from "../index/types";

export const GROWTH_TASK_NAME = "du-growth-snapshot";
/** Often enough for "what grew since this morning"; most runs end at once, because the last snapshot is fresh. */
export const GROWTH_TASK_EVERY = "every 2 hours";
const SCRIPT = "growth-daemon.ts";

/** The main checkout's copy when this file runs from a linked worktree that may be deleted later. */
function scriptPath(): string {
    const here = dirname(fileURLToPath(import.meta.url));
    const inMain = join(getMainRepoRootSync(here), "src/du/lib/growth", SCRIPT);
    return existsSync(inMain) ? inMain : join(here, SCRIPT);
}

export async function scheduleGrowthTask(): Promise<void> {
    const bun = bunProgram();
    await registerTask({
        name: GROWTH_TASK_NAME,
        command: `${escapeShellArg(bun)} run ${escapeShellArg(scriptPath())}`,
        every: GROWTH_TASK_EVERY,
        overwrite: true,
        notify: "failure",
        timeoutMs: 45 * 60_000,
        retries: 0,
        retention: { maxAgeDays: 14, minRuns: 14 },
        priority: "low",
        description: `Folder-size snapshots for ${toolCommand("du growth")}, only in quiet moments`,
    });
}

export async function unscheduleGrowthTask(): Promise<boolean> {
    return unregisterTask(GROWTH_TASK_NAME);
}

export async function growthTaskStatus(): Promise<ScheduleStatus> {
    const task = await getTask(GROWTH_TASK_NAME);
    return {
        task: GROWTH_TASK_NAME,
        registered: task !== undefined,
        every: task?.every ?? null,
        command: task?.command ?? null,
    };
}
