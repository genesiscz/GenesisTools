/**
 * `bun run lint:rules`: the repo lint rules for a local run. The rules live in `scripts/ci/lint-rules.ts`; this file
 * only picks which files they read.
 *
 * By default it checks the files changed since the merge base with `origin/master`, edits on disk included, with the
 * flags of the pre-push hook (`--no-rosters`). Measured 2026-11-18: one full scan of the 10,936 tracked files took
 * 72.6 s and 252.7 CPU-seconds with a 2.79 GB peak, and agents ran it about 66 times a day before a report or a push.
 * `--all`, and any run with `CI` set, keeps the full audit with the roster rules, and still refuses a ratchet list or
 * roster allowance that grew against the base.
 *
 * The power rules decide first: gate run.lint-rules (run.lint-rules.all for the full audit), and for the full audit
 * the roster part on its own (run.lint-rules.rosters). A held run exits 75 after its sentence. A held roster part
 * runs the rest with --no-rosters and exits 75 on a pass: partial coverage is never a pass. Under CI every gate runs.
 */

import { join } from "node:path";
import { runTool } from "@genesiscz/utils/cli";
import { env } from "@genesiscz/utils/env";
import { logger, out } from "@genesiscz/utils/logger";
import {
    enforceGate,
    exitCodeOf,
    type GateCaller,
    HELD_EXIT_CODE,
    recordCheckRun,
    runGated,
} from "@genesiscz/utils/power";
import { Command } from "commander";

const CHECKER = join(import.meta.dir, "..", "ci", "lint-rules.ts");
const DEFAULT_BASE = "origin/master";
/** The checker waits up to 15 minutes for the heavy-check slot that other worktrees share, then scans. */
const RUN_DEADLINE_MS = 30 * 60_000;

export interface LintRulesPlan {
    /** The arguments for `scripts/ci/lint-rules.ts`. */
    args: string[];
    /** One line for the person who ran it: what is checked and how to get the rest. */
    note: string;
}

export function lintRulesPlan({
    base = DEFAULT_BASE,
    all = false,
    ci,
}: {
    base?: string;
    all?: boolean;
    ci: boolean;
}): LintRulesPlan {
    if (all || ci) {
        return {
            args: ["--ratchet-base", base],
            note: `lint:rules: every tracked file${ci && !all ? " (CI is set)" : ""}`,
        };
    }

    return {
        args: ["--no-rosters", "--changed", base, "--working-tree"],
        note: `lint:rules: files changed since the merge base with ${base}, edits on disk included (--all checks every file)`,
    };
}

/** `CI` set at all, an empty value included, as CI runners and `CI= cmd` both mean it. */
export function isCiRun(): boolean {
    return env.has("CI");
}

function runChecker(plan: LintRulesPlan, childEnv: Record<string, string> = {}): number {
    out.println(plan.note);
    const run = Bun.spawnSync([process.execPath, CHECKER, ...plan.args], {
        env: { ...env.getProcessEnv(), ...childEnv },
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        timeout: RUN_DEADLINE_MS,
        killSignal: "SIGKILL",
    });

    if (run.exitedDueToTimeout) {
        logger.error(
            { deadlineMs: RUN_DEADLINE_MS, args: plan.args },
            `lint:rules: the check did not finish within ${RUN_DEADLINE_MS / 60_000} minutes and was killed`
        );
        return 1;
    }

    return run.exitCode ?? 1;
}

/** The checker under the power rules; the exit code of the whole run. */
async function runGatedChecker(input: { plan: LintRulesPlan; full: boolean; command: string }): Promise<number> {
    const caller: GateCaller = { where: "GenesisTools", command: input.command };
    let rostersHeld = false;
    const result = await runGated({
        gate: input.full ? "run.lint-rules.all" : "run.lint-rules",
        caller,
        work: async (childEnv) => {
            let args = input.plan.args;
            // The roster part is decided before the checker builds its roster inputs.
            if (input.full) {
                const rosters = await enforceGate("run.lint-rules.rosters", caller);
                if (!rosters.run) {
                    rostersHeld = true;
                    args = [...args, "--no-rosters"];
                    recordCheckRun({
                        gate: "run.lint-rules.rosters",
                        outcome: "held",
                        durationMs: 0,
                        trigger: "run",
                        snapshot: rosters.hold.snapshot,
                        caller,
                    });
                }
            }

            const code = runChecker({ ...input.plan, args }, childEnv);
            return code === 0 ? { kind: "pass" } : { kind: "fail", exitCode: code };
        },
    });
    const code = exitCodeOf(result);
    if (code === 0 && rostersHeld) {
        out.printlnErr(
            "lint:rules: partial coverage, not a pass: the roster rules did not run (the power rules held run.lint-rules.rosters); every other rule passed."
        );
        return HELD_EXIT_CODE;
    }

    return code;
}

if (import.meta.main) {
    const program = new Command("lint:rules")
        .description("The repo lint rules on the files changed since a base, or on every tracked file")
        .option("--base <ref>", "compare with <ref> (the merge base with it)", DEFAULT_BASE)
        .option("--all", "every tracked file, roster rules included (the full audit; also the mode when CI is set)")
        .action(async (options: { base: string; all?: boolean }) => {
            const all = options.all === true;
            const ci = isCiRun();
            process.exitCode = await runGatedChecker({
                plan: lintRulesPlan({ base: options.base, all, ci }),
                full: all || ci,
                command: `bun run lint:rules${all ? " --all" : ""}${options.base === DEFAULT_BASE ? "" : ` --base ${options.base}`}`,
            });
        });

    await runTool(program, { tool: "lint-rules" });
}
