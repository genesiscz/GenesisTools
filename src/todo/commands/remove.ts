import {
    PROJECT_OPTION_DESCRIPTION,
    reportMissingTodo,
    resolveProjectRoot,
    storeForProject,
} from "@app/todo/lib/project";
import { describeRemoval, removeSyncedItems } from "@app/todo/lib/synced-items";
import { isInteractive, suggestCommand } from "@genesiscz/utils/cli";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { Command } from "commander";
import pc from "picocolors";

export function createRemoveCommand(): Command {
    return new Command("remove")
        .alias("rm")
        .description("Remove a todo, and the Calendar event and Reminders item it was synced to")
        .argument("<id>", "Todo ID")
        .option("--project <path>", PROJECT_OPTION_DESCRIPTION)
        .option("-y, --yes", "Skip confirmation (required in non-interactive mode)")
        .action(async (id, opts) => {
            const projectRoot = resolveProjectRoot(opts.project);
            const store = storeForProject(opts.project);
            const existing = await store.getForRemoval(id);

            if (!existing) {
                const missing = await reportMissingTodo(id, projectRoot);

                out.error(pc.red(missing.message));

                process.exit(1);
            }

            if (!isInteractive() && !opts.yes) {
                out.error("Error: --yes required for non-interactive removal.");
                out.error(suggestCommand("tools todo remove", { add: [id, "--yes"] }));
                process.exit(1);
            }

            if (isInteractive() && !opts.yes) {
                const synced = existing.reminders.some((reminder) => reminder.synced && reminder.syncId);
                const confirm = await p.confirm({
                    message: `Remove "${existing.title}" (${id})${synced ? " and its Calendar event and Reminders item" : ""}?`,
                    cancel: "back",
                });

                if (p.isCancel(confirm) || !confirm) {
                    p.cancel("Cancelled.");
                    process.exit(0);
                }
            }

            // A todo already dropped (its attachments were still to move) has no platform items left.
            // The items go first: a todo removed before them would leave events nobody points at.
            const live = await store.get(id);
            const platform = live ? describeRemoval(await removeSyncedItems({ store, todo: live }), id) : undefined;
            const removed = await store.remove(id);

            if (removed) {
                out.println(`Removed ${id}`);

                for (const line of platform?.stdout ?? []) {
                    out.println(line);
                }

                for (const line of platform?.stderr ?? []) {
                    out.error(pc.red(line));
                }

                if (platform?.failed) {
                    process.exitCode = 1;
                }
            } else {
                out.error(`Failed to remove ${id}`);
                process.exit(1);
            }
        });
}
