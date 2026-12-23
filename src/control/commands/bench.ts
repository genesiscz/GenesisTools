import { suggestCommand } from "@genesiscz/utils/cli";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger, out } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage/storage";
import { type Command, InvalidArgumentError } from "commander";
import {
    createExecutor,
    DEFAULT_EXECUTOR,
    DEFAULT_MODEL,
    EXECUTOR_LINES,
    EXECUTOR_NAMES,
    type ExecutorName,
    modelOf,
} from "../lib/bench/executors";
import type { BenchRun, BenchTrial } from "../lib/bench/run-format";
import { SUITES, type SuiteName } from "../lib/bench/types";

const { log } = logger.scoped("control-bench");
const TOOL = toolCommand("control");
const ARENA_KEY = "bench.arena";

interface BenchFlags {
    suite?: unknown;
    executor?: unknown;
    versus?: unknown;
    versusModel?: string;
    runs: number;
    model: string;
    only?: string[];
    json?: boolean;
    compare?: string;
    list?: boolean;
    arena?: string;
    commit?: string;
}

function parseRuns(value: string): number {
    const runs = Number(value);
    if (!Number.isInteger(runs) || runs < 1 || runs > 50) {
        throw new InvalidArgumentError("a whole number from 1 to 50");
    }

    return runs;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function progress(trial: BenchTrial, executor?: string) {
    const values = Object.entries(trial.values).map(([key, value]) => `${key} ${Math.round(value)}`);
    const detail = trial.outcome === "measured" ? values.join(", ") : (trial.why ?? "");
    const who = executor ? `, ${executor}` : "";
    out.printlnErr(`  ${trial.run}. ${trial.name}${who}: ${trial.outcome}${detail ? ` (${detail})` : ""}`);
}

/** The plans of a suite, and for the arena the hash of the folder that they serve. */
async function plansFor(suite: SuiteName, arena: string | undefined) {
    const { desktopPlans, dotPlans } = await import("../lib/bench/runner");
    if (suite === "dots") {
        return { plans: dotPlans() };
    }

    if (suite === "tasks") {
        return { plans: desktopPlans() };
    }

    const storage = new Storage("control");
    const folder = arena ?? (await storage.getConfigValue<string>(ARENA_KEY));
    if (!folder) {
        throw new Error(
            `Name the skydive-arena folder of a MiniSkydive checkout once: ${TOOL} bench --suite arena --arena <folder>`
        );
    }

    const { arenaHash, arenaPlans } = await import("../lib/bench/arena");
    const plans = arenaPlans(folder);
    if (arena) {
        await storage.setConfigValue(ARENA_KEY, arena);
    }

    return { plans, arena: arenaHash(folder) };
}

interface Contestant {
    name: ExecutorName;
    model: string;
}

/** Plays the suite once for each contestant, turn by turn, and stores one run for each. */
async function play(suite: SuiteName, contestants: Contestant[], flags: BenchFlags): Promise<BenchRun[] | undefined> {
    const [{ playSuite, playedResults }, source, store] = await Promise.all([
        import("../lib/bench/runner"),
        import("../lib/bench/source"),
        import("../lib/bench/store"),
    ]);
    const { plans: all, arena } = await plansFor(suite, flags.arena);
    const unknown = (flags.only ?? []).filter((name) => !all.some((plan) => plan.name === name));
    if (unknown.length) {
        throw new Error(`No ${suite} named ${unknown.join(", ")}. Known: ${all.map((plan) => plan.name).join(", ")}`);
    }

    const plans = flags.only ? all.filter((plan) => flags.only?.includes(plan.name)) : all;
    const executors = await Promise.all(contestants.map(({ name, model }) => createExecutor(name, model)));
    const who = contestants.map(({ name, model }) => `${name} with ${modelOf(name, model)}`);
    const code = await source.readSource(flags.commit);
    const outcome = await withInterrupt(
        async (signal) => {
            const asked = await Promise.allSettled(executors.map((executor) => executor.ready?.(signal)));
            const skipped = asked.flatMap((result, i) =>
                result.status === "rejected" ? [{ executor: who[i], reason: errorText(result.reason) }] : []
            );
            if (skipped.length) {
                return { skipped };
            }

            const started = new Date();
            const before = source.load();
            out.printlnErr(`${suite}: ${plans.length} x ${flags.runs}, ${who.join(" and ")}`);
            const results = await playSuite({
                plans,
                executors,
                runs: flags.runs,
                signal,
                onTrial: (trial, executor) => progress(trial, executors.length > 1 ? executor.name : undefined),
            });
            return { started, before, results };
        },
        { handleTermination: true, onInterrupt: () => out.printlnErr("Stopping. The finished trials are kept.") }
    );
    if (outcome.skipped) {
        for (const { executor, reason } of outcome.skipped) {
            out.printlnErr(`Skipped ${executor}: ${reason}`);
        }

        out.printlnErr("No window opened and no run was stored.");
        if (flags.json) {
            out.result({ skipped: outcome.skipped });
        }

        process.exitCode = 1;
        return undefined;
    }

    const { started, before, results } = outcome;
    const after = source.contentHashes();
    if (after.live !== code.live || after.native !== code.native) {
        log.warn({ before: code, after }, "the code changed while the bench ran");
        out.printlnErr("The code under test changed during the run, so its commit and hashes name only the start.");
    }

    const error = results.find((result) => result.error !== undefined)?.error;
    const played = playedResults(results);
    const { existsSync } = await import("node:fs");
    const runs = played.map(({ result, contestant: i }): BenchRun => {
        const run: BenchRun = {
            version: 1,
            id: store.newRunId(suite, started, (id) => existsSync(store.runPath(id))),
            suite,
            executor: executors[i].name,
            model: modelOf(contestants[i].name, contestants[i].model),
            complete: result.complete,
            startedAt: started.toISOString(),
            finishedAt: new Date().toISOString(),
            source: { ...code, ...(arena ? { arena } : {}) },
            machine: source.readMachine(),
            load: { before, after: source.load() },
            options: { runs: flags.runs, ...(flags.only ? { only: flags.only } : {}) },
            trials: result.trials,
        };
        out.printlnErr(`Stored ${store.saveRun(run)}`);
        return run;
    });
    for (const [i, result] of results.entries()) {
        if (!result.trials.length) {
            out.printlnErr(`No trial of ${who[i]} ended, so it has no stored run.`);
            process.exitCode = 1;
        }
    }

    if (error !== undefined) {
        log.error({ error }, "the bench stopped early");
        out.printlnErr(`The bench stopped early: ${errorText(error)}`);
        process.exitCode = 1;
    }

    return runs;
}

async function printComparison(before: BenchRun, after: BenchRun, json?: boolean) {
    const [{ compareRuns, comparisonWarnings }, { renderComparison }] = await Promise.all([
        import("../lib/bench/compare"),
        import("../lib/bench/render"),
    ]);
    if (json) {
        const rows = compareRuns(before, after);
        out.result({ before, after, comparison: rows, warnings: comparisonWarnings(before, after) });
        return;
    }

    out.println(renderComparison(before, after));
}

function notFound(ref: string): Error {
    return new Error(`No stored run matches ${ref}. See ${TOOL} bench --list`);
}

async function bench(flags: BenchFlags) {
    const store = await import("../lib/bench/store");
    if (flags.list) {
        const { renderList } = await import("../lib/bench/render");
        const runs = store.loadRuns();
        if (flags.json) {
            const { DESKTOP_TASKS, forExecutor } = await import("../lib/bench/tasks");
            const { ARENA_GAMES } = await import("../lib/bench/arena-games");
            out.result({
                executors: EXECUTOR_NAMES,
                tasks: DESKTOP_TASKS.map(forExecutor),
                arena: ARENA_GAMES,
                runs: runs.map(({ trials, ...run }) => ({ ...run, trials: trials.length })),
            });
            return;
        }

        out.println(renderList(runs, EXECUTOR_LINES));
        return;
    }

    const suite = await pickEnumFlag({
        tool: TOOL,
        subcommand: ["bench"],
        flag: "--suite",
        given: flags.suite,
        values: SUITES,
    });
    const executor = await pickEnumFlag({
        tool: TOOL,
        subcommand: ["bench"],
        flag: "--executor",
        given: flags.executor,
        values: EXECUTOR_NAMES,
        fallback: DEFAULT_EXECUTOR,
    });
    const versus = await pickEnumFlag({
        tool: TOOL,
        subcommand: ["bench"],
        flag: "--versus",
        given: flags.versus,
        values: EXECUTOR_NAMES,
    });
    if (suite === null || executor === null || versus === null) {
        return;
    }

    if (versus && flags.compare) {
        throw new Error("--versus plays the other side now and --compare reads it from a stored run. Use one of them.");
    }

    if (flags.versusModel && !versus) {
        throw new Error("--versus-model names the model of the --versus executor. Add --versus <executor>.");
    }

    const [left, right] = flags.compare?.split("..") ?? [];
    if (left && right) {
        const runs = store.loadRuns();
        const after = store.findRun(runs, right, { suite });
        const before = store.findRun(runs, left, { suite: suite ?? after?.suite, not: after?.id });
        if (!before || !after) {
            throw notFound(before ? right : left);
        }

        await printComparison(before, after, flags.json);
        return;
    }

    if (suite === undefined) {
        out.printlnErr(suggestCommand(TOOL, { replaceCommand: ["bench", "--suite", SUITES.join("|")] }));
        process.exitCode = 1;
        return;
    }

    const contestants: Contestant[] = [
        { name: executor, model: flags.model },
        ...(versus ? [{ name: versus, model: flags.versusModel ?? flags.model }] : []),
    ];
    // Looked up first: a wrong name must not cost ten minutes.
    const stored = left
        ? store.findRun(store.loadRuns(), left, { suite, executor, model: modelOf(executor, flags.model) })
        : undefined;
    if (left && !stored) {
        throw notFound(left);
    }

    const { withFileLock, LockTimeoutError } = await import("@genesiscz/utils/storage/file-lock");
    const runs = await withFileLock(store.benchDir("bench.lock"), () => play(suite, contestants, flags), 0).catch(
        (error: unknown) => {
            throw error instanceof LockTimeoutError
                ? new Error("Another bench is running. Two at once would disturb each other's times.")
                : error;
        }
    );
    if (!runs) {
        return;
    }

    const [run, other] = runs;
    const before = stored ?? other;
    if (before) {
        await printComparison(before, run, flags.json);
        return;
    }

    if (flags.json) {
        out.result(run);
        return;
    }

    const { renderRun } = await import("../lib/bench/render");
    out.println(renderRun(run));
}

export function registerBenchCommand(program: Command): void {
    program
        .command("bench")
        .description(
            "Measure how far we are from Skydive: reaction to dots, 20 desktop tasks with checks in code, or the 13 Skydive-Arena games. Drives only windows it opens itself, and stores each run."
        )
        .option("--suite [name]", `What to play: ${SUITES.join(", ")}`)
        .option("--runs <n>", "Passes over the suite", parseRuns, 5)
        .option("--executor [name]", `Who drives: ${EXECUTOR_NAMES.join(", ")} (default: ${DEFAULT_EXECUTOR})`)
        .option(
            "--model <id>",
            "apple (on this Mac), or provider/model, which gets pictures of the bench windows",
            DEFAULT_MODEL
        )
        .option("--versus [executor]", "Play this executor too, turn by turn under the same load, and compare")
        .option("--versus-model <id>", "The model of the --versus executor (default: the one of --model)")
        .option("--only <names>", "Only these modes, tasks or games, separated by commas", (value: string) =>
            value.split(",").map((name) => name.trim())
        )
        .option(
            "--compare <ref>",
            "Compare with a stored run id or commit after the run, or <ref>..<ref> without a run"
        )
        .option("--list", "Show the suites, tasks, games and stored runs. Starts nothing")
        .option("--arena <folder>", "The skydive-arena folder of a MiniSkydive checkout; remembered for later runs")
        .option("--commit <sha>", "The commit of a copy made with git archive, which cannot tell its own")
        .option("--json", "Print the stored run or the comparison as JSON")
        .action(bench);
}
