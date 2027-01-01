import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getDaemonPid } from "@app/daemon/daemon";
import { getDaemonStatus, installLaunchd } from "@app/daemon/lib/launchd";
import { registerTask, unregisterTask } from "@app/daemon/lib/register";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { getTask } from "@genesiscz/utils/daemon/config";
import { env } from "@genesiscz/utils/env";
import { getMainRepoRootSync } from "@genesiscz/utils/git/worktree";
import { escapeShellArg } from "@genesiscz/utils/string";

export const PLAN_TASK = "clips-post-planned";

/** The main checkout's launcher when this runs from a worktree that may be deleted later. */
export function launcher(): string {
    const here = dirname(fileURLToPath(import.meta.url));
    const local = join(here, "../../../../tools");
    const main = join(getMainRepoRootSync(here), "tools");
    return existsSync(main) ? main : local;
}

/** Looks each minute for a post that a person approved and whose time came. Only a saved plan calls this. */
export async function armPlanTask(): Promise<void> {
    await registerTask({
        name: PLAN_TASK,
        command: `${escapeShellArg(launcher())} clips post-due`,
        every: "every 1 minute",
        overwrite: true,
        notify: "failure",
        timeoutMs: 30 * 60_000,
        retries: 0,
        description: `Posts that wait for their time (${toolCommand("clips plans")})`,
    });
}

/** Whether tools daemon runs and holds the task of the planned posts. */
export async function readClock(): Promise<{ daemon: boolean; armed: boolean }> {
    const task = await getTask(PLAN_TASK);
    return { daemon: getDaemonPid() !== null, armed: task?.enabled === true };
}

/**
 * The agent of launchd is one for this Mac and belongs to his real home. A copy of a home or a test has its own list of
 * tasks (`genesisToolsDir("daemon")`) and starts its own daemon, or it would put its folders into his agent.
 */
export const isRealHome = () => env.tools.getHomeEnvKey() === undefined;

/** The person's "Start it": the daemon as `tools daemon` runs it on this Mac. */
export async function startClock(): Promise<void> {
    if (getDaemonPid() !== null) {
        return;
    }

    if (isRealHome() && (await getDaemonStatus()).installed) {
        await installLaunchd();
        return;
    }

    Bun.spawn([launcher(), "daemon", "start"], { stdio: ["ignore", "ignore", "ignore"], detached: true }).unref();
}

/** Without a waiting post the task goes, so nothing runs each minute for nothing. */
export async function disarmPlanTask(): Promise<void> {
    await unregisterTask(PLAN_TASK);
}
