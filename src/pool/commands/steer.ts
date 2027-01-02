import { existsSync } from "node:fs";
import { suggestCommand } from "@genesiscz/utils/cli";
import { agentHere, refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatClock, formatCount, parseDuration } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import { isPoolSupported, type PoolState, readPoolConfig } from "@genesiscz/utils/pool";
import { AWAY_AFTER_MINUTES, awayAfterMinutes } from "@genesiscz/utils/pool/policy";
import type { Command } from "commander";
import { frontPath } from "../lib/install";
import { chooseMode, forgetChoice, setAwayAfter, setPoolState } from "../lib/state-change";

const STATES: Readonly<Record<PoolState, { does: string; saved: string }>> = {
    off: {
        does: "Every command runs as without the pool, within a second also the ones that wait",
        saved: "The pool is off.",
    },
    yield: {
        does: "Builds and video work step back behind your programs, and one key goes to one job at a time",
        saved: "The pool yields: builds step back, and two jobs never fight for one lock.",
    },
    on: {
        does: "As yield, and tests and builds also get a number of workers that follows what is free",
        saved: "The pool is on.",
    },
};

const DEFAULT_TIME = "2h";

/** Reads "2h"; tells and returns null when it is no time. */
function endOf(text: string): number | null {
    const ms = parseDuration(text);

    if (ms > 0) {
        return Date.now() + ms;
    }

    out.log.error(`"${text}" is no time. Examples: 30m, 2h, 1h30m.`);
    process.exitCode = 1;
    return null;
}

function warnWhenItDoesNothing(): void {
    if (readPoolConfig().policy.state === "off") {
        out.log.warn("The pool is off, so this changes nothing yet.");
    } else if (!existsSync(frontPath())) {
        const install = suggestCommand(toolCommand("pool"), { replaceCommand: ["install"] });
        out.log.warn(`The shims are not installed, so only our own tools ask the pool. ${install} installs them.`);
    }
}

export function registerSteerCommands(program: Command): void {
    for (const state of ["off", "yield", "on"] as const) {
        program
            .command(state)
            .description(STATES[state].does)
            .action(async () => {
                if (refuseWithoutPerson(`Switching the pool to "${state}"`)) {
                    return;
                }

                if (!isPoolSupported() && state !== "off") {
                    out.log.error("The pool works on macOS only.");
                    process.exitCode = 1;
                    return;
                }

                await setPoolState(state);
                out.log.success(STATES[state].saved);

                if (state !== "off") {
                    warnWhenItDoesNothing();
                }
            });
    }

    program
        .command("quiet")
        .description('Be nicer to the Mac: the small numbers of the mode "low" for all sessions, also from an agent')
        .argument("[time]", "how long, such as 30m or 2h", DEFAULT_TIME)
        .action(async (time: string) => {
            const until = endOf(time);

            if (until === null) {
                return;
            }

            const choice = await chooseMode({ mode: "low", until, by: agentHere() ? "agent" : "owner" });

            if (!choice.ok) {
                const end =
                    choice.stays.until === null
                        ? "until its owner ends it"
                        : `until ${formatClock(choice.stays.until)}`;
                out.log.warn(`The owner chose the mode "${choice.stays.mode}" by hand, and it stays ${end}.`);
                process.exitCode = 1;
                return;
            }

            out.log.success(`Quiet until ${formatClock(until)}.`);
            warnWhenItDoesNothing();
        });

    program
        .command("away")
        .description("Nobody is at the Mac: the big numbers, also while somebody uses it")
        .argument("[time]", "how long, such as 30m or 2h", DEFAULT_TIME)
        .action(async (time: string) => {
            const until = endOf(time);

            if (until === null || refuseWithoutPerson("Lifting the limits")) {
                return;
            }

            await chooseMode({ mode: "away", until, by: "owner" });
            out.log.success(`The big numbers until ${formatClock(until)}.`);
            warnWhenItDoesNothing();
        });

    program
        .command("away-after")
        .description(
            "Show or set the minutes without a key or the pointer after which the big numbers come by themselves"
        )
        .argument("[minutes]", "1 to 240")
        .action(async (text: string | undefined) => {
            if (text === undefined) {
                const minutes = readPoolConfig().policy.awayAfterMinutes ?? AWAY_AFTER_MINUTES;
                out.println(`Away after ${formatCount(minutes, "minute")} without a key or the pointer.`);
                return;
            }

            const parsed = awayAfterMinutes.safeParse(Number(text));

            if (!parsed.success) {
                out.log.error(`"${text}" is no number of minutes from 1 to 240.`);
                process.exitCode = 1;
                return;
            }

            if (refuseWithoutPerson("Setting when nobody counts as at the Mac")) {
                return;
            }

            await setAwayAfter(parsed.data);
            out.log.success(`Away after ${formatCount(parsed.data, "minute")} without a key or the pointer.`);
        });

    program
        .command("auto")
        .description("End a choice by hand: the Mac says again which mode fits")
        .action(() => {
            if (refuseWithoutPerson("Ending a choice by hand")) {
                return;
            }

            forgetChoice();
            out.log.success("The Mac chooses the mode again.");
        });
}
