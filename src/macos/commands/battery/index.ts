import { isInteractive, suggestCommand, suggestEnumFlag } from "@genesiscz/utils/cli";
import { endWithOutcome } from "@genesiscz/utils/cli/failures/watch";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import type { PowerSnapshot } from "@genesiscz/utils/macos/power";
import {
    createPowerStore,
    describeVerdict,
    enforceGate,
    gateInfo,
    HELD_EXIT_CODE,
    PAUSE_SCOPES,
    type RunnableGateId,
    recordPowerSample,
} from "@genesiscz/utils/power";
import { type PolicyOpInput, type PowerAssume, parseAssume } from "@genesiscz/utils/power/api";
import { Command } from "commander";
import pc from "picocolors";
import { type Parsed, parseDurationFlag, presetOp, ruleSetOp } from "./args";
import { CLI_BY, openPower, readSignals } from "./context";
import { clock, daemonEvery, matchGates, pauseLines, savedStatus } from "./format";
import { runMonitor } from "./monitor";
import { renderCheck, renderRules, renderStatus } from "./render";
import { runRulesEditor } from "./rules-editor";
import { DEFAULT_SAMPLE_EVERY, disableSampler, enableSampler, SAMPLE_TASK_NAME, samplerStatus } from "./sampler";
import { scopeFlag } from "./scope-flag";

const { log, out } = logger.scoped("power");

/** `tools macos battery gate`: an unknown gate id, or a daemon gate (a held gate exits 75, `HELD_EXIT_CODE`). */
const UNKNOWN_GATE_EXIT_CODE = 2;
const SAMPLER_STATES = ["on", "off"] as const;

function fail(message: string): void {
    out.log.error(message);
    process.exitCode = 1;
}

function unwrap<T>(parsed: Parsed<T>): T | null {
    if (!parsed.ok) {
        fail(parsed.message);
        return null;
    }

    return parsed.value;
}

/** A gate id the CLI door may enforce: a known member of a closed family, or any job. Daemon gates are the daemon's. */
function isRunnableGate(id: string): id is RunnableGateId {
    const info = gateInfo(id);
    return info !== null && info.ungated === null && info.family !== "daemon";
}

async function applyOp(parsed: Parsed<PolicyOpInput>): Promise<void> {
    const op = unwrap(parsed);
    if (!op) {
        return;
    }

    const { methods } = await openPower();
    try {
        const view = await methods.apply({ ops: [op], by: CLI_BY });
        log.debug({ op }, "power: rules changed from the CLI");
        out.log.success(`Saved (${op.op}). ${savedStatus(view)}`);
    } catch (err) {
        log.debug({ err, op }, "power: the change was refused");
        fail(err instanceof Error ? err.message : String(err));
    }
}

function collect(value: string, previous: string[]): string[] {
    return [...previous, value];
}

function createRulesCommand(): Command {
    const rules = new Command("rules")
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
        .description("Set the rule of a domain (dev, tooling), a gate or a <family>.* pattern")
        .argument("<target>", "dev, tooling, a gate id (pre-push.typecheck) or a pattern (pre-push.guard.*)")
        .argument("<value>", "a preset name, off (never holds) or inherit (drop the entry)")
        .action(async (target: string, value: string) => {
            await applyOp(ruleSetOp(target, value));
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
                    out.log.error(`No preset named "${name}" to remove (built-in presets cannot be removed).`);
                    process.exitCode = 1;
                    return;
                }

                await applyOp(presetOp({ name, ...opts }));
            }
        );

    return rules;
}

export function registerBatteryCommand(program: Command): void {
    const battery = new Command("battery")
        // `battery --json` is the status; a subcommand's own `--json` (`battery rules --json`) stays with it.
        .enablePositionalOptions()
        .description("Battery, power signals and the power rules that hold expensive work on battery")
        .option("--json", "the status view as JSON")
        .action(async (opts: { json?: boolean }) => {
            const { methods } = await openPower();
            const view = await methods.view({});
            if (opts.json) {
                out.result(view);
                return;
            }

            renderStatus(view);
        });

    battery
        .command("monitor")
        .description("One status line per tick and one event line per transition (Ctrl-C stops)")
        .option("--every <duration>", "time between reads (min 1s)", "5s")
        .option("--for <duration>", "stop after this long")
        .option("--record", `write samples and events into ${toolCommand("metrics")}`)
        .option("--json", "one JSON line per tick and per event")
        .action(async (opts: { every: string; for?: string; record?: boolean; json?: boolean }) => {
            const everyMs = unwrap(parseDurationFlag({ flag: "--every", text: opts.every, minMs: 1_000 }));
            if (everyMs === null) {
                return;
            }

            let forMs: number | null = null;
            if (opts.for !== undefined) {
                forMs = unwrap(parseDurationFlag({ flag: "--for", text: opts.for, minMs: 1_000 }));
                if (forMs === null) {
                    return;
                }
            }

            const { store } = await openPower();
            await runMonitor({ store, everyMs, forMs, record: opts.record ?? false, json: opts.json === true });
        });

    battery
        .command("sample")
        .description(`Record one power reading into ${toolCommand("metrics")} (the sampler daemon task runs this)`)
        .action(async () => {
            let snapshot: PowerSnapshot;
            try {
                snapshot = await readSignals(["battery"]);
            } catch (err) {
                fail(`power: the battery read failed: ${err instanceof Error ? err.message : String(err)}`);
                return;
            }

            const read = snapshot.signals.battery;
            if (read === undefined || !read.ok) {
                fail(`power: the battery read failed: ${read?.reason ?? "no battery reading"}`);
                return;
            }

            const recorded = recordPowerSample(snapshot, "daemon");
            log.debug(
                { recorded },
                recorded === 0 ? "power: the reading has no battery value to record" : "power: sample recorded"
            );
        });

    battery
        .command("sampler")
        .description(`Show, register (on) or remove (off) the daemon task ${SAMPLE_TASK_NAME}`)
        .argument("[state]", "on or off; empty shows the task")
        .option("--every <duration>", "with on: time between samples (min 1m)", DEFAULT_SAMPLE_EVERY)
        .action(async (state: string | undefined, opts: { every: string }) => {
            if (state === undefined) {
                const status = await samplerStatus();
                out.println(
                    status.registered
                        ? `${SAMPLE_TASK_NAME}: ${status.every}${status.enabled ? "" : " (disabled)"}: ${status.command}`
                        : `${SAMPLE_TASK_NAME} is not registered. ${suggestCommand(toolCommand("macos battery"), { replaceCommand: ["sampler", "on"] })} registers it.`
                );
                return;
            }

            if (state === "off") {
                const removed = await disableSampler();
                out.log.info(removed ? `${SAMPLE_TASK_NAME} removed` : `${SAMPLE_TASK_NAME} was not registered`);
                return;
            }

            if (state !== "on") {
                out.printlnErr(
                    suggestEnumFlag(toolCommand("macos battery sampler"), "<state>", SAMPLER_STATES, {
                        subcommand: ["battery", "sampler"],
                        given: state,
                    })
                );
                process.exitCode = 1;
                return;
            }

            const ms = unwrap(parseDurationFlag({ flag: "--every", text: opts.every, minMs: 60_000 }));
            if (ms === null) {
                return;
            }

            const every = daemonEvery(ms);
            if (every === null) {
                fail(`--every ${opts.every} is not a whole number of minutes`);
                return;
            }

            const status = await enableSampler(every);
            out.log.success(`${SAMPLE_TASK_NAME} runs ${status.every}: ${status.command}`);
        });

    battery.addCommand(createRulesCommand());

    battery
        .command("check")
        .description("What each gate decides now, or under an assumed power state; reads only, records nothing")
        .argument("[gate]", "a gate id, a <family>.* pattern or a family name")
        .option(
            "--assume <state>",
            "battery,40 · ac · lid-closed · low-power · hot · in-use · away · keep-awake=<app|app> · adapter=<W>"
        )
        .option("--json", "the view and the matching gates as JSON")
        .action(async (gate: string | undefined, opts: { assume?: string; json?: boolean }) => {
            let assume: PowerAssume | undefined;
            if (opts.assume !== undefined) {
                const parsed = parseAssume(opts.assume);
                if (!parsed.ok) {
                    fail(parsed.message);
                    return;
                }

                assume = parsed.assume;
            }

            const { methods } = await openPower();
            const view = await methods.view({ assume });
            const gates = gate === undefined ? view.gates : matchGates(view.gates, gate);
            if (gates.length === 0) {
                fail(`"${gate}" matches no gate. ${toolCommand("macos battery rules")} --json lists them.`);
                return;
            }

            if (opts.json) {
                out.result({ ...view, gates });
                return;
            }

            renderCheck(view, gates);
        });

    battery
        .command("gate")
        .description(
            `The enforcement door for shells: exit 0 runs, ${HELD_EXIT_CODE} held, ${UNKNOWN_GATE_EXIT_CODE} for an unknown gate or a daemon gate (the daemon decides those)`
        )
        .argument("<gate>", "a gate id: pre-push.typecheck, run.test.suite, job.build-purge")
        .requiredOption("--command <text>", "the command the gate guards (named in the hold sentence)")
        .option("--where <text>", "where it runs (named in the hold sentence)", "a shell")
        .option("--json", "the verdict as JSON")
        .action(async (gate: string, opts: { command: string; where: string; json?: boolean }) => {
            const json = opts.json === true;
            const info = gateInfo(gate);
            if (info === null || info.family === "daemon") {
                out.log.error(
                    info === null
                        ? `"${gate}" is not a gate. ${toolCommand("macos battery rules")} --json lists them.`
                        : `"${gate}" is a daemon gate: the daemon decides it.`
                );
                process.exitCode = UNKNOWN_GATE_EXIT_CODE;
                return;
            }

            if (!isRunnableGate(gate)) {
                // Ungated in the catalog: it always runs.
                if (json) {
                    out.result({ gate, run: true, why: { kind: "ungated", reason: info.ungated } });
                }

                return;
            }

            const verdict = await enforceGate(gate, { where: opts.where, command: opts.command });
            if (json) {
                out.result({ ...verdict, summary: describeVerdict(verdict) });
            }

            if (!verdict.run) {
                endWithOutcome(HELD_EXIT_CODE);
            }
        });

    battery
        .command("pause")
        .description("Pause the rules: every gate (of a scope) runs, for a while or until resumed")
        .argument("[duration]", "how long (30m, 2h); empty pauses until start")
        .option("--scope [scope]", `which rules: ${PAUSE_SCOPES.join(", ")} (default all)`)
        .option("--reason <text>", "why (shown in the status)")
        .action(async (duration: string | undefined, opts: { scope?: string | boolean; reason?: string }) => {
            const scope = await scopeFlag("pause", opts.scope);
            if (scope === null) {
                return;
            }

            let forMs: number | null = null;
            if (duration !== undefined) {
                forMs = unwrap(parseDurationFlag({ flag: "duration", text: duration, minMs: 1_000 }));
                if (forMs === null) {
                    return;
                }
            }

            const { methods } = await openPower();
            const view = await methods.pause({ scope: scope ?? "all", forMs, by: CLI_BY, reason: opts.reason });
            const until = forMs === null ? "until resumed" : `until ${clock(Date.now() + forMs)}`;
            out.log.success(`Rules paused (${scope ?? "all"}) ${until}: those gates run. ${savedStatus(view)}`);
            log.debug({ pauses: pauseLines(view.pauses) }, "power: pause state");
        });

    for (const verb of ["start", "resume"] as const) {
        battery
            .command(verb)
            .description(`End the pause: the rules apply again${verb === "resume" ? " (same as start)" : ""}`)
            .option("--scope [scope]", `which pause to end: ${PAUSE_SCOPES.join(", ")} (default every pause)`)
            .action(async (opts: { scope?: string | boolean }) => {
                const scope = await scopeFlag(verb, opts.scope);
                if (scope === null) {
                    return;
                }

                const { methods } = await openPower();
                const view = await methods.resume({ scope: scope ?? "every", by: CLI_BY });
                const left = pauseLines(view.pauses);
                const ended =
                    left.length === 0
                        ? "The rules apply again."
                        : `Pause of ${scope} ended; still paused: ${pc.yellow(left.join("; "))}`;
                out.log.success(`${ended} ${savedStatus(view)}`);
            });
    }

    program.addCommand(battery);
}
