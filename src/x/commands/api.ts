import { AgentInstructionsError, outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { toCliCommands } from "@genesiscz/utils/api-descriptor/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { createProgressReporter } from "@genesiscz/utils/cli/progress";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { xApi, xCalls } from "../lib/api";
import { answerOf } from "../lib/render";

/** `tools x read`, `media` and `drivers`, made from the tool's one description. `tools x <link>` is `read`. */
export function registerApiCommands(program: Command): void {
    toCliCommands(xApi, program, {
        positional: { read: ["refs..."], media: ["refs..."] },
        defaultMethod: "read",
        extra: () => [{ flags: "--json", description: "print the result as JSON" }],
        async run(method, params, extra) {
            const reporter = createProgressReporter();
            let result: unknown;

            try {
                result = await withInterrupt((signal) =>
                    xCalls.call(method, params, { signal, progress: reporter.onProgress })
                ).finally(() => reporter.stop());
            } catch (error) {
                if (!(error instanceof AgentInstructionsError)) {
                    throw error;
                }

                outputAgentInstructions(error.instructions, { json: extra.json === true });
                process.exitCode = 1;
                return;
            }

            const { text, failed } = answerOf(method, result, "cli");

            if (extra.json === true) {
                out.result(result);
            } else {
                out.print(`${text}\n`);
            }

            if (failed) {
                process.exitCode = 1;
            }
        },
    });
}
