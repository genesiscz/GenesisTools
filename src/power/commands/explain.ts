import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { readPowerMemory } from "@genesiscz/utils/power";
import { renderCliKeyRow } from "@genesiscz/utils/table";
import type { Command } from "commander";
import pc from "picocolors";
import { fail } from "../lib/cli";
import { openPower } from "../lib/context";
import { explainGate } from "../lib/explain";
import { findWork } from "../lib/work";

const { out } = logger.scoped("power");

export function registerExplain(power: Command): void {
    power
        .command("explain")
        .description("What a piece of work does, what it waits for and why; without a name: every name")
        .argument("[name]", 'a name ("Published notes"), a gate id or a family')
        .option("--json", "the same as JSON")
        .action(async (name: string | undefined, opts: { json?: boolean }) => {
            const cli = await openPower(name);
            if (name === undefined) {
                const named = cli.gates.filter(({ info }) => info.explain !== null).map(({ info }) => info);
                if (opts.json) {
                    out.result(named);
                    return;
                }

                const texts = new Map(named.map(({ title, explain }) => [title, explain]));
                out.println(
                    [...texts]
                        .sort()
                        .map(([title, text]) => `${pc.bold(title)}\n  ${text}`)
                        .join("\n")
                );
                return;
            }

            const view = await cli.methods.view({});
            const gates = findWork(view.gates, name);
            if (gates.length === 0) {
                fail(`"${name}" is no work that the rules know. ${toolCommand("power explain")} lists the names.`);
                return;
            }

            const memory = readPowerMemory();
            const explained = gates.map((gate) =>
                explainGate({
                    gate,
                    task: cli.tasks.find((task) => gate.info.id === `daemon.${task.name}`),
                    memory,
                    now: view.at,
                    isOnly: view.gates.filter(({ info }) => info.title === gate.info.title).length === 1,
                })
            );
            if (opts.json) {
                out.result(explained);
                return;
            }

            for (const { title, explain, rows } of explained) {
                out.println(`\n${pc.bold(title)}`);
                if (explain) {
                    out.println(`  ${explain}`);
                }

                for (const [label, text] of rows) {
                    renderCliKeyRow(label, text, 14);
                }
            }
        });
}
