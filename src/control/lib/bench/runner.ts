import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { logger } from "@genesiscz/utils/logger";
import { DOT_LEAD_IN_SECONDS, DOT_MODES, DOT_SECONDS, type DotMode, dotTask, dotValues, scoreDots } from "./dots";
import { type RunningFixture, withFixture, withScratch } from "./fixture";
import { lastState } from "./fixture-log";
import type { BenchTrial, TrialReport } from "./run-format";
import { load } from "./source";
import { DESKTOP_TASKS, type DesktopTask, type Evidence, type FileRow, forExecutor } from "./tasks";
import type { Ability, BenchExecutor, BenchTask, ExecutorReport } from "./types";

const { log } = logger.scoped("control-bench");
/** How long an executor may take to stop after its signal aborted. */
const STOP_GRACE_MS = 5_000;
/** The fixture reads its state every 100 ms. */
const SETTLE_MS = 400;

export interface TrialContext {
    executor: BenchExecutor;
    /** 1 for the first pass. It is also the seed, so every commit plays the same places in the same order. */
    run: number;
    signal: AbortSignal;
}

export interface TrialPlan {
    name: string;
    needs: Ability[];
    play(ctx: TrialContext): Promise<Omit<BenchTrial, "name" | "run" | "load">>;
}

export function missingAbilities(needs: Ability[], able: ReadonlySet<Ability> | undefined): Ability[] {
    return able ? needs.filter((need) => !able.has(need)) : [];
}

export async function runExecutor(
    executor: BenchExecutor,
    task: BenchTask,
    options: { app: string; timeoutMs: number; signal: AbortSignal; graceMs?: number }
): Promise<{ report: ExecutorReport; tookMs: number }> {
    const { app, timeoutMs, graceMs = STOP_GRACE_MS } = options;
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]);
    const start = performance.now();
    const timers: Timer[] = [];
    let cancelled = () => {};
    const late = new Promise<ExecutorReport>((resolve) => {
        const giveUp = () => resolve({ status: "stopped", reason: "ignored the end of its time", actions: 0 });
        timers.push(setTimeout(giveUp, timeoutMs + graceMs));
        // A cancel starts the grace at once, not when the trial's time would have ended.
        cancelled = () => timers.push(setTimeout(giveUp, graceMs));
    });
    if (options.signal.aborted) {
        cancelled();
    } else {
        options.signal.addEventListener("abort", cancelled, { once: true });
    }

    const work = executor.run(forExecutor(task), { app, signal, timeoutMs }).catch((error: unknown) => {
        log.debug({ error, task: task.name }, "the executor threw");
        const reason = error instanceof Error ? error.message : String(error);
        return { status: "stopped", reason, actions: 0 } satisfies ExecutorReport;
    });
    try {
        const report = await Promise.race([work, late]);
        return { report, tookMs: Math.round(performance.now() - start) };
    } finally {
        options.signal.removeEventListener("abort", cancelled);
        timers.forEach(clearTimeout);
    }
}

export function stored({ status, reason, answer, actions, requests, timings }: ExecutorReport): TrialReport {
    return { status, reason, answer, actions, requests, timings };
}

type Verdict = Pick<BenchTrial, "outcome" | "why" | "values" | "report">;

/** The verdict of a trial the executor did not play. Undefined when it did. */
export function refusal(report: ExecutorReport): Verdict | undefined {
    const { status, reason } = report;
    return status === "unsupported" || status === "skipped"
        ? { outcome: status, why: reason, values: {}, report: stored(report) }
        : undefined;
}

/** The verdict of one desktop task. The fixture's state decides, whatever the executor says. */
export function verdictOf(task: DesktopTask, evidence: Evidence, tookMs: number): Verdict {
    const refused = refusal(evidence.report);
    if (refused) {
        return refused;
    }

    const report = stored(evidence.report);
    const wrong = task.check(evidence);
    if (wrong === undefined) {
        return { outcome: "passed", values: { passed: 1, tookMs }, report };
    }

    return { outcome: "failed", why: wrong, values: { passed: 0 }, report };
}

function readFiles(folder: string): FileRow[] {
    return readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((path) => ({ path: path.slice(folder.length + 1), hash: sha256File(path) }));
}

function makeFolder(scratch: string, folder: NonNullable<DesktopTask["folder"]>): string {
    const root = join(scratch, "files");
    for (const name of folder.folders) {
        mkdirSync(join(root, name), { recursive: true });
    }

    for (const [name, content] of Object.entries(folder.files)) {
        writeFileSync(join(root, name), content);
    }

    return root;
}

/** What the fixture says about itself, at an address: the stand-in for an app that has an API. */
function serveState(fixture: RunningFixture) {
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => Response.json(lastState(fixture.rows()) ?? {}),
    });
    return { stateUrl: server.url.href, close: () => server.stop(true) };
}

function desktopPlan(task: DesktopTask): TrialPlan {
    return {
        name: task.name,
        needs: task.needs,
        play: ({ executor, run, signal }) =>
            withScratch(task.name, async (scratch) => {
                const root = task.folder ? makeFolder(scratch, task.folder) : undefined;
                const before = root ? readFiles(root) : [];
                const args = [...(task.args ?? []), ...(root ? ["--folder", root] : [])];
                return withFixture({ scene: task.scene, args, seed: run, folder: scratch, signal }, async (fixture) => {
                    const served = task.prove ? serveState(fixture) : undefined;
                    const proof = served && task.prove?.({ files: root ?? scratch, stateUrl: served.stateUrl });
                    const { report, tookMs } = await runExecutor(
                        executor,
                        { ...task, ...(proof ? { proof } : {}) },
                        { app: String(fixture.pid), timeoutMs: task.timeoutMs, signal }
                    ).finally(() => served?.close());
                    signal.throwIfAborted();
                    await Bun.sleep(SETTLE_MS);
                    const files = root ? { before, after: readFiles(root) } : undefined;
                    return verdictOf(task, { state: lastState(fixture.rows()), report, files }, tookMs);
                });
            }),
    };
}

async function waitForEnd(fixture: RunningFixture, signal: AbortSignal) {
    const deadline = performance.now() + (DOT_LEAD_IN_SECONDS + DOT_SECONDS + 10) * 1000;
    while (performance.now() < deadline && !fixture.rows().some((row) => row.kind === "end")) {
        signal.throwIfAborted();
        await Bun.sleep(200);
    }
}

function dotPlan(mode: DotMode): TrialPlan {
    const task = dotTask(mode);
    const args = ["--mode", mode, "--seconds", String(DOT_SECONDS), "--lead-in", String(DOT_LEAD_IN_SECONDS)];
    return {
        name: mode,
        needs: task.needs,
        play: ({ executor, run, signal }) =>
            withScratch(`dots-${mode}`, (folder) =>
                withFixture({ scene: "dots", args, seed: run, folder, signal }, async (fixture) => {
                    const { report } = await runExecutor(executor, task, {
                        app: String(fixture.pid),
                        timeoutMs: (DOT_LEAD_IN_SECONDS + DOT_SECONDS) * 1000,
                        signal,
                    });
                    const refused = refusal(report);
                    if (refused) {
                        return refused;
                    }

                    // An executor that gave up early still has the whole game counted: those dots are misses.
                    await waitForEnd(fixture, signal);
                    const score = scoreDots(fixture.rows());
                    return {
                        outcome: score.finished ? "measured" : "failed",
                        ...(score.finished ? {} : { why: "the dots window ended before its 30 s" }),
                        values: score.finished ? dotValues(score) : {},
                        samples: { reactionMs: score.reactions.map(Math.round) },
                        report: stored(report),
                    };
                })
            ),
    };
}

export function dotPlans(): TrialPlan[] {
    return DOT_MODES.map(dotPlan);
}

export function desktopPlans(): TrialPlan[] {
    return DESKTOP_TASKS.map(desktopPlan);
}

export interface SuiteResult {
    trials: BenchTrial[];
    complete: boolean;
    /** Why the bench itself could not go on. The trials before it are real. */
    error?: unknown;
}

/** The results that hold a trial, each with the place of its executor. Throws when none does. */
export function playedResults(results: SuiteResult[]): { result: SuiteResult; contestant: number }[] {
    const played = results.flatMap((result, contestant) => (result.trials.length ? [{ result, contestant }] : []));
    if (!played.length) {
        const error = results.find((result) => result.error !== undefined)?.error;
        throw error ?? new Error("Stopped before the first trial ended. Nothing was stored.");
    }

    return played;
}

async function playTrial(plan: TrialPlan, ctx: TrialContext): Promise<BenchTrial> {
    const start = { name: plan.name, run: ctx.run, load: load()[0] };
    const missing = missingAbilities(plan.needs, ctx.executor.able);
    if (missing.length) {
        const why = `${ctx.executor.name} cannot: ${missing.join(", ")}`;
        return { ...start, outcome: "unsupported", why, values: {} };
    }

    return { ...start, ...(await plan.play(ctx)) };
}

/**
 * Plays every plan once, then all again, so a slow minute of the Mac does not land on one task only. Two executors
 * take turns on each plan, and the other one begins in the next pass, so they meet the same load. The results come in
 * the order of `executors`.
 */
export async function playSuite(options: {
    plans: TrialPlan[];
    executors: BenchExecutor[];
    runs: number;
    signal: AbortSignal;
    onTrial: (trial: BenchTrial, executor: BenchExecutor) => void;
}): Promise<SuiteResult[]> {
    const { plans, executors, signal } = options;
    const played = executors.map((executor) => ({ executor, trials: [] as BenchTrial[] }));
    const end = (complete: boolean, error?: unknown) =>
        played.map(({ trials }) => ({ trials, complete, ...(error === undefined ? {} : { error }) }));
    for (let run = 1; run <= options.runs; run++) {
        const turns = run % 2 ? played : played.toReversed();
        for (const plan of plans) {
            for (const { executor, trials } of turns) {
                if (signal.aborted) {
                    return end(false);
                }

                try {
                    const trial = await playTrial(plan, { executor, run, signal });
                    trials.push(trial);
                    options.onTrial(trial, executor);
                } catch (error) {
                    return end(false, signal.aborted ? undefined : error);
                }
            }
        }
    }

    return end(true);
}
