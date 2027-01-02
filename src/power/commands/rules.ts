import { isInteractive } from "@genesiscz/utils/cli";
import { logger } from "@genesiscz/utils/logger";
import { createPowerStore } from "@genesiscz/utils/power";
import type { PolicyOpInput } from "@genesiscz/utils/power/api";
import type { Command } from "commander";
import { type Parsed, presetOp, ruleSetOps } from "../lib/args";
import { fail, unwrap } from "../lib/cli";
import { CLI_BY, openPower } from "../lib/context";
import { savedStatus } from "../lib/format";
import { renderRules } from "../lib/render";
import { runRulesEditor } from "../lib/rules-editor";

const { log, out } = logger.scoped("power");

async function applyOps(parsed: Parsed<PolicyOpInput[]>): Promise<void> {
    const ops = unwrap(parsed);
    if (!ops) {
        return;
    }

    const { methods } = await openPower();
    try {
        const view = await methods.apply({ ops, by: CLI_BY });
        log.debug({ ops }, "power: rules changed from the CLI");
        const saved = ops.map((op) => ("key" in op ? `${op.op} ${op.key}` : op.op)).join(", ");
        out.log.success(`Saved (${saved}). ${savedStatus(view)}`);
    } catch (err) {
        log.debug({ err, ops }, "power: the change was refused");
        fail(err instanceof Error ? err.message : String(err));
    }
}

function collect(value: string, previous: string[]): string[] {
    return [...previous, value];
}

export function registerRules(power: Command): void {
    const rules = power
        .command("rules")
        .description("Show or edit the power rules: a TTY editor, else the rules and the commands that change them")
        .option("--json", "the whole view (presets, gates, verdicts, schema) as JSON")
        .action(async (opts: { json?: boolean }) => {
            const cli = await openPower();
            if (opts.json) {
                out.result(await cli.methods.view({}));
                return;
            }

            if (!isInteractive()) {
                renderRules(await cli.methods.view({}));
                return;
            }

            await runRulesEditor(cli);
        });

    rules
        .command("set")
        .description("Set the rule of a domain (dev, tooling), of one piece of work or of a <family>.* pattern")
        .argument("<target>", 'dev, tooling, a name ("Published notes"), a gate id (pre-push.typecheck) or a pattern')
        .argument("<value>", "a preset name, off (never holds) or inherit (drop the entry)")
        .action(async (target: string, value: string) => {
            const { gates } = await openPower();
            await applyOps(ruleSetOps({ target, value, gates }));
        });

    rules
        .command("preset")
        .description("Create, replace or remove a preset")
        .argument("<name>", "the preset name")
        .option("--when <conditions>", "one AND-group, e.g. on=battery,below=90 (repeat for OR)", collect, [])
        .option("--description <text>", "what the preset is for")
        .option("--remove", "remove the preset")
        .option("--replace-with <preset>", "with --remove: the preset its users switch to")
        .action(
            async (
                name: string,
                opts: { when: string[]; description?: string; remove?: boolean; replaceWith?: string }
            ) => {
                if (opts.remove && !Object.hasOwn(createPowerStore().read().policy.presets, name)) {
                    fail(`No preset named "${name}" to remove (built-in presets cannot be removed).`);
                    return;
                }

                const op = presetOp({ name, ...opts });
                await applyOps(op.ok ? { ok: true, value: [op.value] } : op);
            }
        );
}
