/** The integrations of this Mac, as the store reaches them: the table, the owner's file and the daemon task. */
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { isTaskRegistered, registerTask, unregisterTask } from "@genesiscz/utils/daemon/register";
import { logger } from "@genesiscz/utils/logger";
import { hostEffectRefusal } from "@genesiscz/utils/test-process";
import type { IntegrationPort, ReaderPort } from "@genesiscz/utils/work/integrations/doors";
import { INTAKE_TICK_MINUTES } from "@genesiscz/utils/work/integrations/run";
import { integrationsDocument } from "@genesiscz/utils/work/integrations/settings";
import type { TriggerTask } from "@genesiscz/utils/work/triggers/types";
import { routeOf } from "../doors/route";
import { LOCAL_STORE, loadStores } from "../lib/stores";
import { INTEGRATIONS } from "./index";
import { outboxPerson } from "./person";

export const INTAKE_TASK_NAME = "work-intake";
/**
 * Longer than a run, because the window of the vault stands for three minutes and no signal ends it. A task that is
 * killed under that window writes down no refusal, so the next run opens the window again instead of after a day.
 */
export const INTAKE_TASK_LIMIT_MS = 300_000;

/** A `tools` command, so the task runs through the app and a privacy grant belongs to the app, never to bun. */
const TASK: TriggerTask = {
    task: INTAKE_TASK_NAME,
    every: `every ${INTAKE_TICK_MINUTES} minutes`,
    command: toolCommand("work intake-run", "--store", LOCAL_STORE),
};

/** The account layer and the model client load for a real question only: every `tools work` command imports this file. */
const readersOnCall: ReaderPort = {
    call: async (ask) => (await import("./readers")).readersOf().call(ask),
    problem: async (reader) => (await import("./readers")).readersOf().problem(reader),
    options: async () => (await import("./readers")).readersOf().options(),
    async notes() {
        try {
            return (await import("@app/brain/lib/service")).notesForReader();
        } catch (error) {
            // The notes only help a reader. Without them it reads as it did before there were any.
            logger.warn({ error }, "the owner's notes could not be read for a reader of an integration");
            return "";
        }
    },
};

export function integrationPort(): IntegrationPort {
    return {
        table: () => Object.values(INTEGRATIONS),
        // Without a person nothing goes out. A test that took the sandbox home away must not reach a real page.
        person: () => (hostEffectRefusal("A text to an outside page", "") === null ? outboxPerson() : null),
        readers: () => readersOnCall,
        document: () => integrationsDocument(),
        isLocal(project) {
            const loaded = loadStores();
            // A file that does not read could name this project, so nothing is filed until it does.
            return loaded.kind === "ok" && routeOf({ project }, loaded.file).kind === "local";
        },
        async scheduled() {
            try {
                return await isTaskRegistered(INTAKE_TASK_NAME);
            } catch (error) {
                logger.warn({ error, task: INTAKE_TASK_NAME }, "the daemon config could not be read");
                return null;
            }
        },
        async install({ dryRun }) {
            if (!dryRun) {
                await registerTask({
                    name: TASK.task,
                    command: TASK.command,
                    every: TASK.every,
                    priority: "low",
                    retries: 0,
                    timeoutMs: INTAKE_TASK_LIMIT_MS,
                    notify: false,
                    overwrite: true,
                    description: "File what the integrations of the work store find as spotted items",
                });
            }

            return TASK;
        },
        async uninstall({ dryRun }) {
            // A Mac without the task keeps its daemon config as it is: no write at all.
            const removed =
                !dryRun && (await isTaskRegistered(INTAKE_TASK_NAME)) && (await unregisterTask(INTAKE_TASK_NAME));
            return { task: INTAKE_TASK_NAME, removed };
        },
    };
}
