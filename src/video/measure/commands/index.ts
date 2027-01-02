import { toCliCommands } from "@genesiscz/utils/api-descriptor/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { createProgressReporter } from "@genesiscz/utils/cli/progress";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { MEASURE_METHODS, measureCalls } from "../api";
import { READOUT } from "../name";
import { measureAnswer } from "../render";
import { registerAnswersCommand } from "./answers";
import { arrangeHelp, inHelpOrder } from "./help";
import { registerProveCommand } from "./prove";
import { registerWindowCommands } from "./window";

const PREFIX = `${READOUT.command}_`;

/** `tools video readout …`: the methods that agents call over MCP and in the REPL, without their prefix. */
export function registerMeasureCommands(program: Command): void {
    const measure = program
        .command(READOUT.command)
        .description("Measure what happens in a video: the voice, the words, the face and things that move");
    const methods = MEASURE_METHODS.map((method) => ({ ...method, name: method.name.slice(PREFIX.length) }));
    toCliCommands(
        {
            id: READOUT.command,
            global: "video",
            title: READOUT.title,
            summary: "Measure what happens in a video",
            methods: inHelpOrder(methods),
        },
        measure,
        {
            positional: {
                preflight: ["path"],
                sense: ["target"],
                follow: ["target"],
                length: ["target"],
                who: ["target"],
                run: ["target"],
                show: ["target"],
                forget: ["target"],
                baseline: ["target"],
                note: ["target"],
                clues: ["target"],
                exchanges: ["target"],
                mark: ["target"],
                fair: ["target"],
                look: ["target"],
                conclude: ["target"],
                film: ["target"],
                judge: ["target"],
                report: ["target"],
                meter: ["target"],
                truth: ["target"],
            },
            extra: () => [{ flags: "--json", description: "print the result as JSON" }],
            async run(method, params, extra) {
                const name = `${PREFIX}${method}`;
                const reporter = createProgressReporter();
                const result = await withInterrupt((signal) =>
                    measureCalls.call(name, params, { signal, progress: reporter.onProgress })
                ).finally(() => reporter.stop());

                if (extra.json === true) {
                    out.result(result);
                } else {
                    out.print(`${measureAnswer(name, result)}\n`);
                }
            },
        }
    );
    registerProveCommand(measure);
    registerAnswersCommand(measure);
    registerWindowCommands(measure);
    arrangeHelp(measure);
}
