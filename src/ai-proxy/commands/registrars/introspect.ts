import { runIntrospectCommand } from "@app/ai-proxy/commands/introspect";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { Command } from "commander";

const SECTIONS = ["accounts", "endpoints", "models", "cursor", "all"] as const;

export function register(program: Command): void {
    program
        .command("introspect")
        .alias("ls")
        .description("Print full copy-paste inventory for Cursor BYOK")
        .option("--json", "Machine-readable output")
        .option("--show-secrets", "Include full proxy API key in output")
        .option("--clipboard", "Copy output to clipboard")
        .option("--section [name]", "accounts|endpoints|models|cursor|all")
        .option("--account <name>", "Limit to one account")
        .action(async (options) => {
            const section = await pickEnumFlag({
                tool: toolCommand("ai-proxy", "introspect"),
                subcommand: ["introspect"],
                flag: "--section",
                given: options.section,
                values: SECTIONS,
            });
            if (section === null) {
                return;
            }

            await runIntrospectCommand({ ...options, section });
        });
}
