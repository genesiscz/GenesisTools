import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import { programOnPath } from "@genesiscz/utils/process/program-on-path";
import type { Command } from "commander";
import { runExact } from "../lib/skip";

export function registerSkipCommand(program: Command): void {
    program
        .command("skip")
        .description(
            "Run one command that shares with nobody: all cores, normal priority, no turn. For a run that the user ordered and whose numbers must be exact"
        )
        .requiredOption("--why <text>", 'the user\'s order, in their words. "missed" shows it')
        .argument("<command...>", "the command, after --")
        .passThroughOptions()
        .addHelpText(
            "after",
            `\nExample:\n  ${toolCommand("pool skip")} --why "measure the clips tests before and after" -- bun scripts/test.ts --profile src/clips\n`
        )
        .action(async (command: string[], { why }: { why: string }) => {
            if (why.trim().split(/\s+/).length < 3) {
                out.log.error("--why needs the user's order in at least three words.");
                process.exitCode = 1;
                return;
            }

            if (!command[0].includes("/") && !programOnPath(command[0])) {
                out.log.error(`${command[0]}: command not found`);
                process.exitCode = 127;
                return;
            }

            process.exitCode = await runExact(command, why.trim());
        });
}
