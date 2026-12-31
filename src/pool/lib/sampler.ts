import { getTask } from "@app/daemon/lib/config";
import { registerTask, unregisterTask } from "@app/daemon/lib/register";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";

/** The catalog of the power gates lists `daemon.pool-look` as never held: a missing hour says nothing about the Mac. */
export const LOOK_TASK_NAME = "pool-look";

export async function isSamplerOn(): Promise<boolean> {
    return (await getTask(LOOK_TASK_NAME))?.enabled === true;
}

export async function enableSampler(): Promise<void> {
    const command = toolCommand("pool look");
    await registerTask({
        name: LOOK_TASK_NAME,
        command,
        every: "every 1 minute",
        overwrite: true,
        notify: false,
        // A missed look is not worth a retry: the next one comes in a minute.
        retries: 0,
        timeoutMs: 30_000,
        // Never `low`: it measures what a program at normal priority feels.
        priority: "normal",
        retention: { maxAgeDays: 1, minRuns: 20 },
        description: `How fast the Mac feels, and the busy cores of agent jobs, into ${toolCommand("metrics")} (${command})`,
    });
}

export async function disableSampler(): Promise<boolean> {
    return await unregisterTask(LOOK_TASK_NAME);
}
