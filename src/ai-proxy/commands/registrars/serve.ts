import { runServeCommand } from "@app/ai-proxy/commands/serve";
import { THINKING_MODES } from "@app/ai-proxy/lib/thinking-config";
import type { CursorTranslationMode } from "@app/ai-proxy/lib/types";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { Command } from "commander";

export function register(program: Command): void {
    program
        .command("serve")
        .description("Start the OpenAI-compatible proxy server")
        .option("--port <number>", "Listen port", (value) => Number.parseInt(value, 10))
        .option("--host <host>", "Listen host")
        .option("--translate-cursor <mode>", "Cursor translation mode: auto|on|off")
        .option("--thinking [mode]", "Thinking presentation: raw|cursor|folded")
        .option("--no-translate", "Disable Cursor translation")
        .action(async (options) => {
            const thinking = await pickEnumFlag({
                tool: toolCommand("ai-proxy", "serve"),
                subcommand: ["serve"],
                flag: "--thinking",
                given: options.thinking,
                values: THINKING_MODES,
            });
            if (thinking === null) {
                return;
            }

            await runServeCommand({
                port: options.port,
                host: options.host,
                translateCursor: options.translateCursor as CursorTranslationMode | undefined,
                thinking,
                noTranslate: options.noTranslate,
            });
        });
}
