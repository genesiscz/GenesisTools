import { registerTask, unregisterTask } from "@app/daemon/lib/register";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { getTask } from "@genesiscz/utils/daemon/config";
import { escapeShellArg } from "@genesiscz/utils/string";
import { launcher } from "./publishers/plan-task";

export const TICK_TASK = "clips-tick";
/** The run of each day that the tick took over. */
const OLD_DAILY_TASK = "clips-prepare-daily";

/** Looks every 15 minutes for new recordings and for work that can go on. Only a person who watches somebody starts it. */
export async function armTick(): Promise<void> {
    if ((await getTask(TICK_TASK))?.enabled !== true) {
        await registerTask({
            name: TICK_TASK,
            command: `${escapeShellArg(launcher())} clips tick`,
            every: "every 15 minutes",
            overwrite: true,
            notify: "failure",
            timeoutMs: 10 * 60_000,
            retries: 0,
            priority: "low",
            description: `New recordings of the streamers that you watch (${toolCommand("clips watch")})`,
        });
    }

    if (await getTask(OLD_DAILY_TASK)) {
        await unregisterTask(OLD_DAILY_TASK);
    }
}

export async function disarmTick(): Promise<void> {
    await unregisterTask(TICK_TASK);
}
