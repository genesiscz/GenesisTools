import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { parseDuration } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { readPowerLog, readPowerMemory } from "@genesiscz/utils/power";
import type { Command } from "commander";
import { fail } from "../lib/cli";
import { openPower } from "../lib/context";
import { filterLog, logLines, waitingNow } from "../lib/log-view";
import { findWork } from "../lib/work";

const { out } = logger.scoped("power");

const PARTS = ["changes", "holds"] as const;

export function registerLog(power: Command): void {
    power
        .command("log")
        .description("When background work began to wait, and when it was free again, with the reason; newest first")
        .option("--since <duration>", "how far back (2h, 3d)", "24h")
        .option("--job <name>", 'only this work: a name ("AI account limits") or a gate id')
        .option(
            "--only [part]",
            `${PARTS.join(" or ")}: changes of background work, or checks on code that did not run`
        )
        .option("--json", "the lines as JSON, oldest first")
        .action(async (opts: { since: string; job?: string; only?: string | boolean; json?: boolean }) => {
            const only = await pickEnumFlag({
                tool: toolCommand("power log"),
                subcommand: ["log"],
                flag: "--only",
                given: opts.only,
                values: PARTS,
            });
            if (only === null) {
                return;
            }

            const back = parseDuration(opts.since);
            if (back <= 0) {
                fail(`--since "${opts.since}" is not a duration (2h, 3d)`);
                return;
            }

            const gates = opts.job === undefined ? undefined : findWork((await openPower(opts.job)).gates, opts.job);
            if (gates?.length === 0) {
                fail(`"${opts.job}" is no work that the rules know. ${toolCommand("power explain")} lists the names.`);
                return;
            }

            const now = Date.now();
            const entries = filterLog(readPowerLog({ since: now - back }), {
                gates: gates?.map(({ info }) => info.id),
                kind: only === undefined ? undefined : only === "changes" ? "change" : "hold",
            });
            if (opts.json) {
                out.result(entries);
                return;
            }

            const waits = gates || only === "holds" ? [] : waitingNow(readPowerMemory(), now);
            const shown =
                entries.length > 0
                    ? logLines(entries, Date.now())
                    : [`Nothing began to wait and nothing was free again in the last ${opts.since}.`];
            const open = waits.length > 0 ? ["", "Waits now", ...waits.map((line) => `  ${line}`)] : [];
            out.println([...shown, ...open].join("\n"));
        });
}
