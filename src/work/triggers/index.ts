/**
 * The trigger kinds. A new kind is one folder beside these and one row here; the library reaches the table through
 * the `TriggerPort` (`WorkPorts.triggers`), and a saved trigger names its kind by the row's key.
 */

import { join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { batteryPower } from "@genesiscz/utils/compress/transparent-run";
import { isTaskRegistered, registerTask, unregisterTask } from "@genesiscz/utils/daemon/register";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { logger } from "@genesiscz/utils/logger";
import { bunProgram } from "@genesiscz/utils/process/program-on-path";
import { shellCommandLine } from "@genesiscz/utils/shell/quote";
import type {
    PowerSource,
    TriggerKind,
    TriggerPort,
    TriggerTask,
    TriggerTaskRemoval,
} from "@genesiscz/utils/work/triggers/types";
import { adoItemKind } from "./ado-item";
import { dateKind } from "./date";
import { githubIssueKind } from "./github-issue";
import { githubPrKind } from "./github-pr";
import { gitlabIssueKind } from "./gitlab-issue";
import { gitlabMrKind } from "./gitlab-mr";
import { mailKind } from "./mail";

/** The daemon task that runs the triggers (`tools work triggers-install`). */
export const TRIGGER_TASK_NAME = "work-triggers";

/** The daemon task runs a pass every five minutes; each trigger's own next check decides whether it reads. */
const TRIGGERS_EVERY = "every 5 minutes";

/** The daemon task as an install writes it: one triggers pass through daemon.ts beside this file. */
function triggerTask(): TriggerTask {
    const daemon = join(moduleDir(import.meta), "daemon.ts");
    return {
        task: TRIGGER_TASK_NAME,
        every: TRIGGERS_EVERY,
        command: shellCommandLine([bunProgram(), "run", daemon]),
    };
}

/** The triggersInstall method (`tools work triggers-install`, the Work screen's Install button): one daemon config write. */
async function installTriggerTask({ dryRun }: { dryRun: boolean }): Promise<TriggerTask> {
    const task = triggerTask();

    if (dryRun) {
        return task;
    }

    await registerTask({
        name: task.task,
        command: task.command,
        every: task.every,
        priority: "low",
        retries: 0,
        timeoutMs: 120_000,
        notify: false,
        overwrite: true,
        description: `Fire the work items' triggers (${toolCommand("work triggers-run")})`,
    });
    return task;
}

/**
 * The triggersUninstall method (`tools work triggers-uninstall`, the Work screen's Uninstall button): one daemon config
 * write. The checks and the reminders stop on this Mac; the saved triggers stay and fire again after an install.
 */
async function uninstallTriggerTask({ dryRun }: { dryRun: boolean }): Promise<TriggerTaskRemoval> {
    // A Mac without the task keeps its daemon config as it is: no write at all.
    if (dryRun || !(await isTaskRegistered(TRIGGER_TASK_NAME))) {
        return { task: TRIGGER_TASK_NAME, removed: false };
    }

    return { task: TRIGGER_TASK_NAME, removed: await unregisterTask(TRIGGER_TASK_NAME) };
}

/** The order is the order `trigger` tries `accepts` in when no --kind is given. */
export const TRIGGER_KINDS = {
    "gitlab-mr": gitlabMrKind(),
    "github-pr": githubPrKind(),
    "gitlab-issue": gitlabIssueKind(),
    "github-issue": githubIssueKind(),
    "ado-item": adoItemKind(),
    mail: mailKind(),
    date: dateKind,
} satisfies Record<string, TriggerKind>;

export type TriggerKindId = keyof typeof TRIGGER_KINDS;

/** A failed probe (no pmset, Linux) is "unknown", which the run treats as AC. */
async function powerSource(): Promise<PowerSource> {
    try {
        return (await batteryPower()) ? "battery" : "ac";
    } catch {
        return "unknown";
    }
}

export function triggerPort(kinds: readonly TriggerKind[] = Object.values(TRIGGER_KINDS)): TriggerPort {
    return {
        kinds: () => kinds,
        power: powerSource,
        scheduled: async () => {
            try {
                return await isTaskRegistered(TRIGGER_TASK_NAME);
            } catch (error) {
                logger.warn({ error, task: TRIGGER_TASK_NAME }, "the daemon config could not be read");
                return null;
            }
        },
        install: installTriggerTask,
        uninstall: uninstallTriggerTask,
    };
}
