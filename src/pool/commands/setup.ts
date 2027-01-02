import { suggestEnumFlag } from "@genesiscz/utils/cli";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import { formatDotStatus } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { examine } from "../lib/doctor";
import { installPool, uninstallPool } from "../lib/install";
import { disableSampler, enableSampler, isSamplerOn, LOOK_TASK_NAME } from "../lib/sampler";

const SAMPLER_STATES = ["on", "off"] as const;
const list = (names: readonly string[]): string => (names.length > 0 ? names.join(", ") : "none");

export function registerSetupCommands(program: Command): void {
    program
        .command("install")
        .description("Write the shims and the block in the shell files that puts them on the PATH of agents only")
        .action(async () => {
            if (refuseWithoutPerson("Changing your shell files")) {
                return;
            }

            const { programs, files } = await installPool();
            out.log.success(`Shims for ${list(programs)}. Shell files that changed: ${list(files)}.`);
            out.log.info(`A running agent keeps its old PATH. ${toolCommand("pool doctor")} checks a new one.`);
        });

    program
        .command("uninstall")
        .description("Take the block out of the shell files; the shims become files that only find the real program")
        .action(async () => {
            if (refuseWithoutPerson("Changing your shell files")) {
                return;
            }

            const { programs, files } = await uninstallPool();
            out.log.success(
                `Shims that only pass through: ${list(programs)}. Shell files that changed: ${list(files)}.`
            );
        });

    program
        .command("doctor")
        .description("Check the config, the shims, the front and the shells of each agent; it changes nothing")
        .option("--json", "the findings as JSON")
        .action(async (options: { json?: boolean }) => {
            const findings = await examine();

            if (findings.some(({ level }) => level === "err")) {
                process.exitCode = 1;
            }

            if (options.json) {
                out.result(findings);
                return;
            }

            const width = Math.max(...findings.map(({ what }) => what.length));

            for (const { level, what, detail } of findings) {
                out.println(`${formatDotStatus(level, what.padEnd(width))}  ${detail}`);
            }
        });

    program
        .command("sampler")
        .description("The look each minute that measures how the Mac feels: show it, or switch it")
        .argument("[state]", "on or off")
        .action(async (state?: string) => {
            if (state === undefined) {
                const isOn = await isSamplerOn();
                out.println(`${LOOK_TASK_NAME} is ${isOn ? "on: one look each minute" : "off"}.`);
                return;
            }

            if (state === "on") {
                await enableSampler();
                out.log.success(`${LOOK_TASK_NAME} is on: one look each minute.`);
            } else if (state === "off") {
                await disableSampler();
                out.log.success(`${LOOK_TASK_NAME} is off.`);
            } else {
                out.log.error(suggestEnumFlag(toolCommand("pool sampler"), "<state>", SAMPLER_STATES));
                process.exitCode = 1;
            }
        });
}
