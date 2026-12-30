import { toCliCommands } from "@genesiscz/utils/api-descriptor/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { createProgressReporter } from "@genesiscz/utils/cli/progress";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { sheets, videoApi, videoCalls } from "../lib/api";
import { videoAnswer } from "../lib/render";

/** `tools video sheets`: the described method that agents also call over MCP and in the REPL. `probe` is the CLI's own. */
export function registerSheetsCommand(program: Command): void {
    toCliCommands({ ...videoApi, methods: [sheets] }, program, {
        positional: { sheets: ["path"] },
        extra: () => [{ flags: "--json", description: "print the result as JSON" }],
        async run(method, params, extra) {
            const reporter = createProgressReporter();
            const result = await withInterrupt((signal) =>
                videoCalls.call(method, params, { signal, progress: reporter.onProgress })
            ).finally(() => reporter.stop());

            if (extra.json === true) {
                out.result(result);
            } else {
                out.print(`${videoAnswer(method, result)}\n`);
            }
        },
    });
}
