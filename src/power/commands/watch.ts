import { suggestCommand, suggestEnumFlag } from "@genesiscz/utils/cli";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { type PowerSnapshot, recordPowerSample } from "@genesiscz/utils/power";
import type { Command } from "commander";
import { parseDurationFlag } from "../lib/args";
import { fail, unwrap } from "../lib/cli";
import { openPower, readSignals } from "../lib/context";
import { daemonEvery } from "../lib/format";
import { runMonitor } from "../lib/monitor";
import { DEFAULT_SAMPLE_EVERY, disableSampler, enableSampler, SAMPLE_TASK_NAME, samplerStatus } from "../lib/sampler";

const { log, out } = logger.scoped("power");

const SAMPLER_STATES = ["on", "off"] as const;

/** The power over time: a live view, one sample, and the task that samples. */
export function registerWatch(power: Command): void {
    power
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

    power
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

    power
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
                        : `${SAMPLE_TASK_NAME} is not registered. ${suggestCommand(toolCommand("power"), { replaceCommand: ["sampler", "on"] })} registers it.`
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
                    suggestEnumFlag(toolCommand("power sampler"), "<state>", SAMPLER_STATES, {
                        subcommand: ["sampler"],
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
}
