import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { isInteractive } from "@genesiscz/utils/cli/is-interactive";
import { agentHere } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatClock, parseDuration } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { dropTrials, isPoolSupported, readTrials, withPoolLock } from "@genesiscz/utils/pool";
import type { Command } from "commander";
import { binDir, writeShims } from "../lib/install";
import { trialLines } from "../lib/status-text";
import { startTrial } from "../lib/trial-start";

interface StartFlags {
    for: string;
    state?: string | boolean;
    quote?: string;
    saidIn?: string;
}

const STATES = ["on", "yield"] as const;

export function registerTrialCommands(program: Command): void {
    const trial = program
        .command("trial")
        .description("The pool for single sessions while it is off for all others: who has it, and until when")
        .action(() => {
            const trials = readTrials();
            out.println(trials.length > 0 ? trialLines(trials).join("\n") : "No session has a trial.");
        });

    trial
        .command("start <sessions...>")
        .description("Give these sessions the pool for a time; an agent needs the owner's own words for it")
        .option("--for <time>", "how long, such as 2h or 1d", "12h")
        .option("--state [state]", `${STATES.join(" or ")} (default on)`)
        .option("--quote <words>", "the exact words in which the owner asks for it")
        .option("--said-in <session>", "the session in which the owner wrote them")
        .action(async (sessions: string[], flags: StartFlags) => {
            const state = await pickEnumFlag({
                tool: toolCommand("pool"),
                subcommand: ["trial", "start"],
                flag: "--state",
                given: flags.state,
                values: STATES,
                fallback: "on",
            });
            const lastsMs = parseDuration(flags.for);

            if (state === null) {
                return;
            }

            if (lastsMs <= 0 || !isPoolSupported()) {
                out.log.error(
                    lastsMs <= 0 ? `"${flags.for}" is no time. Examples: 2h, 1d.` : "The pool works on macOS only."
                );
                process.exitCode = 1;
                return;
            }

            const by = agentHere() !== null || !isInteractive() ? "agent" : "owner";

            try {
                const { quote, saidIn } = flags;
                const wish = { sessions, state, lastsMs, quote, saidIn };
                const trials = await startTrial(wish, by, undefined, () => writeShims());
                out.log.success(`The pool is ${state} for these sessions until ${formatClock(trials[0].until)}.`);
                out.println(trialLines(trials).join("\n"));
                out.println(
                    `\nTheir commands meet it when ${binDir()} stands first on PATH. No shell file was changed.`
                );
                out.println(`End it: ${toolCommand("pool trial end")}`);
            } catch (error) {
                out.log.error(error instanceof Error ? error.message : String(error));
                process.exitCode = 1;
            }
        });

    trial
        .command("end")
        .description("End every trial now; a job that runs goes on, and one that waits starts")
        .action(async () => {
            // Under the lock: a start that writes its files now is ended whole, not one session of it.
            const gone = await withPoolLock(() => dropTrials("all"));
            out.log.success(gone.length > 0 ? `Ended for ${gone.join(", ")}.` : "No session had a trial.");
        });
}
