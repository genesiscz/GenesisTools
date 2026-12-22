import { getTask } from "@app/daemon/lib/config";
import { registerTask, unregisterTask } from "@app/daemon/lib/register";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";

const { log } = logger.scoped("power");

/** The daemon task that records one power sample; the catalog lists `daemon.power-sample` as never held. */
export const SAMPLE_TASK_NAME = "power-sample";
export const DEFAULT_SAMPLE_EVERY = "10m";

export function sampleTaskCommand(): string {
    return toolCommand("macos battery sample");
}

export interface SamplerStatus {
    registered: boolean;
    every: string | null;
    enabled: boolean | null;
    command: string | null;
}

export async function samplerStatus(): Promise<SamplerStatus> {
    const task = await getTask(SAMPLE_TASK_NAME);
    if (!task) {
        return { registered: false, every: null, enabled: null, command: null };
    }

    return { registered: true, every: task.every, enabled: task.enabled, command: task.command };
}

/** Registers (or rewrites) the sampler task; `every` is the daemon form (`every 10 minutes`). */
export async function enableSampler(every: string): Promise<SamplerStatus> {
    const command = sampleTaskCommand();
    await registerTask({
        name: SAMPLE_TASK_NAME,
        command,
        every,
        overwrite: true,
        notify: "failure",
        // A missed sample is not worth a retry: the next one comes in minutes.
        retries: 0,
        timeoutMs: 60_000,
        priority: "low",
        retention: { maxAgeDays: 3, minRuns: 20 },
        description: `One power reading into ${toolCommand("metrics")} (${command})`,
    });
    log.debug({ task: SAMPLE_TASK_NAME, every, command }, "power: sampler task registered");
    return samplerStatus();
}

export async function disableSampler(): Promise<boolean> {
    const removed = await unregisterTask(SAMPLE_TASK_NAME);
    log.debug({ task: SAMPLE_TASK_NAME, removed }, "power: sampler task removed");
    return removed;
}
