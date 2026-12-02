import { runModelsCommand } from "@app/ai-proxy/commands/models";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { Command } from "commander";

const VISIBILITIES = ["high", "medium", "low"] as const;

export function register(program: Command): void {
    program
        .command("models")
        .description("List proxy model ids and metadata")
        .option("--provider <slug>", "Filter by provider slug")
        .option("--visibility [tier]", "Filter by visibility: high|medium|low")
        .option("--json", "Machine-readable output")
        .option("--cursor-ids", "Print only proxy ids")
        .action(async (options) => {
            const visibility = await pickEnumFlag({
                tool: toolCommand("ai-proxy", "models"),
                subcommand: ["models"],
                flag: "--visibility",
                given: options.visibility,
                values: VISIBILITIES,
            });
            if (visibility === null) {
                return;
            }

            await runModelsCommand({ ...options, visibility });
        });
}
