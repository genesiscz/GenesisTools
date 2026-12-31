import {
    loadTelegramConfig,
    notConfiguredMessage,
    saveTelegramConfig,
    withTelegramConfigLock,
} from "@app/telegram-bot/lib/config";
import { workProjects } from "@app/telegram-bot/lib/items-port";
import { out } from "@genesiscz/utils/logger";
import type { TelegramItemsConfig } from "@genesiscz/utils/telegram-bot/lib/types";
import type { Command } from "commander";

async function saveItems(items: TelegramItemsConfig | undefined): Promise<void> {
    await withTelegramConfigLock(async () => {
        const config = await loadTelegramConfig();

        if (!config) {
            throw new Error(notConfiguredMessage());
        }

        const { items: _old, ...rest } = config;
        await saveTelegramConfig(items === undefined ? rest : { ...rest, items });
    });
}

/** `tools telegram-bot items`: a text to the bot becomes a work item. Off until enabled. */
export function registerItemsCommand(program: Command): void {
    const items = program.command("items").description("Make a work item of each text that you send to the bot");

    items
        .command("status")
        .description("Whether a text becomes a work item, and in which project")
        .option("--json", "machine-readable output")
        .action(async (opts: { json?: boolean }) => {
            const project = (await loadTelegramConfig())?.items?.project ?? null;

            if (opts.json) {
                out.result({ on: project !== null, project });
                return;
            }

            out.println(
                project === null
                    ? "A text to the bot does nothing."
                    : `A text to the bot becomes an item of ${project}.`
            );
        });

    items
        .command("enable <project>")
        .description('Make an item of each text; "#web Fix the login" names another project')
        .action(async (name: string) => {
            const projects = await workProjects();
            const project = projects.find((known) => known.toLowerCase() === name.toLowerCase());

            if (project === undefined) {
                throw new Error(`No project "${name}" in the work store. It has: ${projects.join(", ")}`);
            }

            await saveItems({ project });
            out.println(`A text to the bot becomes an item of ${project}, while the bot runs.`);
        });

    items
        .command("disable")
        .description("A text to the bot does nothing again")
        .action(async () => {
            await saveItems(undefined);
            out.println("A text to the bot does nothing.");
        });
}
