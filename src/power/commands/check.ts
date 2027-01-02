import { endWithOutcome } from "@genesiscz/utils/cli/failures/watch";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { describeVerdict, enforceGate, gateInfo, HELD_EXIT_CODE } from "@genesiscz/utils/power";
import { type PowerAssume, parseAssume } from "@genesiscz/utils/power/api";
import { ASSUME_WORDS } from "@genesiscz/utils/power/assume";
import type { Command } from "commander";
import { fail, isRunnableGate } from "../lib/cli";
import { openPower } from "../lib/context";
import { renderCheck } from "../lib/render";
import { findWork } from "../lib/work";

const { out } = logger.scoped("power");

/** An unknown gate id, or a daemon gate (a held gate exits 75, `HELD_EXIT_CODE`). */
const UNKNOWN_GATE_EXIT_CODE = 2;

/** `check` asks and changes nothing; `gate` is the door for a shell, which acts on the answer. */
export function registerCheck(power: Command): void {
    power
        .command("check")
        .description("What each gate decides now, or under an assumed power state; reads only, records nothing")
        .argument("[gate]", "a name, a gate id, a <family>.* pattern or a family name")
        .option("--assume <state>", `battery,40 or any of: ${ASSUME_WORDS.join(" · ")}`)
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

            const { methods } = await openPower(gate);
            const view = await methods.view({ assume });
            const gates = gate === undefined ? view.gates : findWork(view.gates, gate);
            if (gates.length === 0) {
                fail(`"${gate}" matches no gate. ${toolCommand("power rules")} --json lists them.`);
                return;
            }

            if (opts.json) {
                out.result({ ...view, gates });
                return;
            }

            renderCheck(view, gates);
        });

    power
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
                        ? `"${gate}" is not a gate. ${toolCommand("power rules")} --json lists them.`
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
}
