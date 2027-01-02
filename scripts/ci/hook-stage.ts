#!/usr/bin/env bun
/**
 * The git hooks' stage runner: the power rules decide each stage, and every stage is profiled. Wall time, CPU time
 * (user and system, child processes included), CPU use as a share of one core, the peak memory of the stage's whole
 * process tree and its largest process, the load average when the stage started, and the wait between stages.
 *
 *   bun scripts/ci/hook-stage.ts start <hook> [--no-profile]     plans every gate of the hook with ONE power read,
 *                                                                prints the held stages on stderr and a run folder
 *   bun scripts/ci/hook-stage.ts run <dir> <stage> -- <cmd>      held: the sentence, gate.held and check.run, exit 0;
 *                                                                else runs the stage with GT_POWER_DECIDED, exits its code
 *   bun scripts/ci/hook-stage.ts report <dir> [exit] [ref] [sha] prints the table (held stages show why), appends the
 *                                                                run to the history, records hook.run, removes <dir>
 *   bun scripts/ci/hook-stage.ts sequence <hook>                 runs the hook's HOOK_SEQUENCES rows in order in one
 *                                                                process and stops at the first failure (pre-commit)
 *   bun scripts/ci/hook-stage.ts check <gate> -- <cmd>           one direct check under its run.* gate
 *
 * History: ~/.genesis-tools/logs/pre-push/<YYYY-MM-DD>.jsonl, one JSON line per push. `--no-profile` (the hook passes
 * it for GT_PRE_PUSH_PROFILE=0) stops only the memory sampling and the table: the gates and the metrics still run.
 * When `start` cannot read the rules, every stage runs, as before the rules existed.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, freemem, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { dayLogsDir } from "@genesiscz/utils/logger/day-logs";
import {
    type CheckOutcome,
    createPowerStore,
    decide,
    decisionEnv,
    emptySnapshot,
    exitCodeOf,
    GATE_FAMILIES,
    type GateCaller,
    type GateId,
    type GateOverrides,
    type GateVerdict,
    gateInfo,
    type HeldVerdict,
    neededSignals,
    type PowerInputs,
    type RunnableGateId,
    readOverrides,
    recordCheckRun,
    recordHookRun,
    reportHold,
    runGated,
} from "@genesiscz/utils/power";
import { type PowerSignalName, readPowerSignals } from "@genesiscz/utils/power/signals";
import type { PowerSnapshot } from "@genesiscz/utils/power/snapshot";
import { descendantPids, readProcessesWithUsage } from "@genesiscz/utils/process/processes";
import { formatTable } from "@genesiscz/utils/table";
import { spawnWithDeadline } from "./spawn-deadline";

const { log, out } = logger.scoped("hook-stage");

/** How often the memory of a stage's process tree is sampled. */
const SAMPLE_MS = 500;
/** A stage that runs longer than this is stuck: it is killed and fails the hook. */
const STAGE_DEADLINE_MS = 30 * 60_000;

/** The hooks this runner plans: each is the gate family of the same name. */
export const HOOK_NAMES = ["pre-push", "pre-commit"] as const;
export type HookName = (typeof HOOK_NAMES)[number];

export function isHookName(name: string): name is HookName {
    return (HOOK_NAMES as readonly string[]).includes(name);
}

/** The repository the sentences name, and the command that forces a held stage of each hook. */
const HOOK_CALLER: Record<HookName, { where: string; rerun: string }> = {
    "pre-push": { where: "GenesisTools pre-push", rerun: "GT_POWER=off git push" },
    "pre-commit": { where: "GenesisTools pre-commit", rerun: "GT_POWER=off git commit" },
};

export interface SequenceRow {
    /** The member of the hook's gate family. */
    stage: string;
    title: string;
    argv: readonly string[];
    /** The row runs only when a staged path starts with this prefix. */
    onlyWhenStaged?: string;
}

/** The hooks that run as one bun process, their stages in order. Each stage is a gate of the hook's family. */
export const HOOK_SEQUENCES = {
    "pre-commit": [
        { stage: "biome", title: "biome check --write --staged", argv: ["sh", "scripts/ci/biome-staged.sh"] },
        {
            stage: "biome-dashboard",
            title: "biome check dashboard --staged",
            argv: ["sh", "scripts/ci/biome-staged.sh", "--dashboard"],
            onlyWhenStaged: "src/claude-history-dashboard/",
        },
        // Biome reads only the root's JSON files, so a nested manifest that does not parse passed this hook with "Checked
        // 0 files": d9687720a (2026-10-14) wrote the word `ours` into both plugin manifests and the plugin did not load
        // for 12 h.
        { stage: "json", title: "staged JSON files parse", argv: ["bun", "scripts/ci/check-json.ts", "--staged"] },
        // Biome's unsafe noUnusedImports fix deletes the comment above each import it removes, often the file header,
        // and says only "Fixed N files": on 2026-10-14 a sweep lost a 27-line header that way. The shell guard blocks
        // `biome --unsafe`; this catches the same loss from any other tool. GT_ALLOW_LOST_COMMENTS=1 lets one pass.
        {
            stage: "lost-comments",
            title: "no comment deleted with an import",
            argv: ["bun", "scripts/ci/check-lost-comments.ts", "--staged"],
        },
    ],
} as const satisfies Partial<Record<HookName, readonly SequenceRow[]>>;

/** A hook stage name to its gate id: `guard:logging-guard` of pre-push is `pre-push.guard.logging-guard`. */
export function stageGate(hook: HookName, stage: string): GateId {
    return `${hook}.${stage.replace(/^guard:/, "guard.")}`;
}

/** Every gate a hook can meet: its catalog members and its ungated stages. */
export function hookGates(hook: HookName): GateId[] {
    const family = GATE_FAMILIES[hook];
    return [...Object.keys(family.members), ...Object.keys(family.ungated)].map(
        (member): GateId => `${hook}.${member}`
    );
}

export interface HookPlan {
    hook: HookName;
    startedAt: number;
    /** False for GT_PRE_PUSH_PROFILE=0: no memory sampling and no table. */
    profile: boolean;
    /** The one reading every verdict used; also the source and percent of each check.run. */
    snapshot: PowerSnapshot;
    verdicts: Record<string, GateVerdict>;
}

interface PlanInput {
    hook: HookName;
    inputs: PowerInputs;
    overrides: GateOverrides;
    now: number;
}

/** The union of the signals any gate of the hook needs; empty when no rule needs a reading. */
export function hookSignals(input: PlanInput): PowerSignalName[] {
    const names = new Set<PowerSignalName>();
    for (const gate of hookGates(input.hook)) {
        for (const name of neededSignals({ gate, inputs: input.inputs, overrides: input.overrides, now: input.now })) {
            names.add(name);
        }
    }

    return [...names];
}

/** Pure: the verdict of every gate of the hook from one reading. */
export function planHook(input: PlanInput & { snapshot: PowerSnapshot; profile: boolean }): HookPlan {
    const verdicts: Record<string, GateVerdict> = {};
    for (const gate of hookGates(input.hook)) {
        verdicts[gate] = decide({
            gate,
            inputs: input.inputs,
            snapshot: input.snapshot,
            overrides: input.overrides,
            now: input.now,
        });
    }

    return { hook: input.hook, startedAt: input.now, profile: input.profile, snapshot: input.snapshot, verdicts };
}

export function heldVerdicts(plan: HookPlan): HeldVerdict[] {
    return Object.values(plan.verdicts).filter((verdict): verdict is HeldVerdict => !verdict.run);
}

/** Reads the rules once and the power signals they need once, then plans every gate of the hook. */
async function makePlan(hook: HookName, profile: boolean): Promise<HookPlan> {
    const inputs = createPowerStore().read();
    if (inputs.problems.length > 0) {
        log.warn({ problems: inputs.problems }, `power: ${inputs.problems.length} config entries ignored`);
    }

    const overrides = readOverrides();
    const now = Date.now();
    const names = hookSignals({ hook, inputs, overrides, now });
    const snapshot = names.length === 0 ? emptySnapshot(now) : await readPowerSignals(names);
    const plan = planHook({ hook, inputs, overrides, now, snapshot, profile });
    const unknown = Object.values(plan.verdicts).filter((v) => v.run && v.why.kind === "power-unknown");
    if (unknown.length > 0) {
        log.warn({ hook, gates: unknown.map((v) => v.gate) }, "power: could not read the power state; gates run");
    }

    log.debug(
        { hook, signals: names, held: heldVerdicts(plan).map((v) => v.gate) },
        "hook-stage: the power rules planned the hook"
    );
    return plan;
}

/** The plan, or null with a warning: a hook whose rules cannot be read runs every stage. */
async function safePlan(hook: HookName, profile: boolean): Promise<HookPlan | null> {
    try {
        return await makePlan(hook, profile);
    } catch (error) {
        log.warn({ error, hook }, "hook-stage: the power rules could not be read; every stage runs");
        out.printlnErr(
            `warning: ${hook}: the power rules could not be read (${error instanceof Error ? error.message : String(error)}); every stage runs.`
        );
        return null;
    }
}

function isHookPlan(value: unknown): value is HookPlan {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    return (
        "hook" in value &&
        typeof value.hook === "string" &&
        isHookName(value.hook) &&
        "verdicts" in value &&
        typeof value.verdicts === "object" &&
        value.verdicts !== null &&
        "snapshot" in value
    );
}

function readPlan(dir: string): HookPlan | null {
    const path = join(dir, "plan.json");
    if (!existsSync(path)) {
        return null;
    }

    try {
        const value: unknown = SafeJSON.parse(readFileSync(path, "utf8"));
        return isHookPlan(value) ? value : null;
    } catch (error) {
        log.debug({ error, path }, "hook-stage: the plan does not parse; the stage runs");
        return null;
    }
}

interface StageRecord {
    stage: string;
    startMs: number;
    endMs: number;
    exitCode: number;
    userMs: number;
    systemMs: number;
    /** The largest sum of RSS over the stage's process tree at one sample; null when no sample found the stage alive. */
    peakTreeMB: number | null;
    /** The largest single process of any sample, and its command; null as above. */
    peakProcessMB: number | null;
    peakProcess: string;
    load1AtStart: number;
    freeMBAtStart: number;
    /** Set when the power rules held the stage: why. */
    held?: string;
}

/** The RSS sum of `root` and every descendant, and the largest one, from the shared process reader. */
function treeMemory(root: number): { found: boolean; totalBytes: number; topBytes: number; topName: string } {
    let totalBytes = 0;
    let topBytes = 0;
    let topName = "";
    for (const row of readProcessesWithUsage([root, ...descendantPids(root)])) {
        const bytes = row.usage?.rssBytes ?? 0;
        totalBytes += bytes;
        if (bytes > topBytes) {
            topBytes = bytes;
            topName = row.name;
        }
    }

    // A row with no resident memory is a process that already ended (or was not read): it measures nothing.
    return { found: totalBytes > 0, totalBytes, topBytes, topName };
}

function appendStage(dir: string, record: StageRecord): void {
    // The profile is optional: a record that cannot be written never changes the stage's own result.
    try {
        appendFileSync(join(dir, "stages.jsonl"), `${SafeJSON.stringify(record)}\n`);
    } catch (error) {
        out.printlnErr(
            `hook-stage: could not record stage ${record.stage}: ${error instanceof Error ? error.message : error}`
        );
    }
}

/** The outcome of a finished child for check.run. */
function outcomeOf(exitCode: number, timedOut: boolean): CheckOutcome {
    if (timedOut) {
        return { kind: "timeout" };
    }

    return exitCode === 0 ? { kind: "pass" } : { kind: "fail", exitCode };
}

/**
 * Signals a stage and every process it started, deepest first. Bun's `kill` reaches the direct child only, so a
 * compiler a typecheck stage started would run on after the stage was killed.
 */
export function signalTree(child: { pid: number; kill(signal: NodeJS.Signals): void }, signal: NodeJS.Signals): void {
    for (const pid of descendantPids(child.pid).reverse()) {
        try {
            // pid-verified: a descendant of our running child, read from the process table just now.
            process.kill(pid, signal);
        } catch (error) {
            log.debug({ error, pid, signal }, "a stage process already ended");
        }
    }

    child.kill(signal);
}

/** Passes the wrapper's termination signals on to the whole stage until the returned function is called. */
export function forwardSignals(child: { pid: number; kill(signal: NodeJS.Signals): void }): () => void {
    const handlers = (["SIGTERM", "SIGINT", "SIGHUP"] as const).map((signal) => {
        const handler = () => signalTree(child, signal);
        process.on(signal, handler);
        return { signal, handler };
    });

    return () => {
        for (const { signal, handler } of handlers) {
            process.off(signal, handler);
        }
    };
}

/** Runs one child with the decision env, samples its tree when asked, and kills its whole tree at the deadline. */
async function spawnStage(input: {
    argv: string[];
    childEnv: Record<string, string>;
    sample: boolean;
}): Promise<{ record: Omit<StageRecord, "stage">; timedOut: boolean }> {
    const startMs = Date.now();
    const load1AtStart = loadavg()[0];
    const freeMBAtStart = Math.round(freemem() / 1_048_576);
    const child = Bun.spawn(input.argv, {
        stdio: ["inherit", "inherit", "inherit"],
        env: { ...env.getProcessEnv(), ...input.childEnv },
    });
    // The hook's watchdog kills this wrapper; pass the signal on to the whole stage, so its compiler stops too.
    const stopForwarding = forwardSignals(child);

    let timedOut = false;
    const deadline = setTimeout(() => {
        timedOut = true;
        signalTree(child, "SIGKILL");
    }, STAGE_DEADLINE_MS);
    let peakTreeBytes = 0;
    let peakProcessBytes = 0;
    let peakProcess = "";
    let sampled = false;
    const sample = () => {
        const tree = treeMemory(child.pid);
        if (!tree.found) {
            return;
        }

        sampled = true;
        peakTreeBytes = Math.max(peakTreeBytes, tree.totalBytes);
        if (tree.topBytes > peakProcessBytes) {
            peakProcessBytes = tree.topBytes;
            peakProcess = tree.topName;
        }
    };
    // One sample at once, so a stage shorter than the interval still gets a measured peak while its tree exists.
    if (input.sample) {
        sample();
    }

    const timer = input.sample ? setInterval(sample, SAMPLE_MS) : undefined;
    let exitCode: number;
    try {
        exitCode = await child.exited;
    } finally {
        // A finished stage keeps no handler: its pid can be reused, and a later signal must not reach that process.
        stopForwarding();
        clearInterval(timer);
        clearTimeout(deadline);
    }

    if (timedOut) {
        out.printlnErr(
            `✖ ${input.argv.join(" ")} did not finish within ${STAGE_DEADLINE_MS / 60_000} minutes and was killed`
        );
    }

    const usage = child.resourceUsage();
    return {
        timedOut,
        record: {
            startMs,
            endMs: Date.now(),
            exitCode,
            userMs: usage ? Number(usage.cpuTime.user) / 1000 : 0,
            systemMs: usage ? Number(usage.cpuTime.system) / 1000 : 0,
            peakTreeMB: sampled ? Math.round(peakTreeBytes / 1_048_576) : null,
            // A stage too short for any sample still has its own process's peak from the kernel (not its children's).
            peakProcessMB: sampled
                ? Math.round(peakProcessBytes / 1_048_576)
                : usage
                  ? Math.round(Number(usage.maxRSS) / 1_048_576)
                  : null,
            peakProcess: sampled ? peakProcess : (input.argv[0] ?? ""),
            load1AtStart: Math.round(load1AtStart * 100) / 100,
            freeMBAtStart,
        },
    };
}

function callerFor(hook: HookName, argv: readonly string[]): GateCaller {
    return { ...HOOK_CALLER[hook], command: argv.join(" ") };
}

/** A held stage: the sentence, gate.held, check.run(held). Its record shows why in the table. */
function holdStage(input: { verdict: HeldVerdict; hook: HookName; argv: readonly string[] }): string {
    const caller = callerFor(input.hook, input.argv);
    reportHold(input.verdict, caller);
    recordCheckRun({
        gate: input.verdict.gate,
        outcome: "held",
        durationMs: 0,
        trigger: input.hook,
        snapshot: input.verdict.hold.snapshot,
        caller,
    });
    return input.verdict.hold.reasons.join(" and ");
}

/** Runs one decided stage and records check.run for its gate. */
async function runDecided(input: {
    plan: HookPlan | null;
    hook: HookName;
    gate: GateId;
    argv: string[];
}): Promise<{ record: Omit<StageRecord, "stage">; exitCode: number }> {
    const verdict = input.plan?.verdicts[input.gate];
    const now = Date.now();
    const childEnv = verdict ? decisionEnv(verdict, now) : {};
    const run = await spawnStage({ argv: input.argv, childEnv, sample: input.plan?.profile !== false });
    if (gateInfo(input.gate)) {
        const outcome = outcomeOf(run.record.exitCode, run.timedOut);
        recordCheckRun({
            gate: input.gate,
            outcome: outcome.kind,
            durationMs: run.record.endMs - run.record.startMs,
            trigger: input.hook,
            snapshot: input.plan?.snapshot ?? null,
            caller: callerFor(input.hook, input.argv),
            exitCode: outcome.kind === "fail" ? outcome.exitCode : undefined,
        });
    }

    return { record: run.record, exitCode: run.timedOut ? 124 : run.record.exitCode };
}

function heldRecord(stage: string, held: string): StageRecord {
    const now = Date.now();
    return {
        stage,
        startMs: now,
        endMs: now,
        exitCode: 0,
        userMs: 0,
        systemMs: 0,
        peakTreeMB: null,
        peakProcessMB: null,
        peakProcess: "",
        load1AtStart: Math.round(loadavg()[0] * 100) / 100,
        freeMBAtStart: Math.round(freemem() / 1_048_576),
        held,
    };
}

async function runStage(input: { dir: string; stage: string; argv: string[] }): Promise<number> {
    const plan = readPlan(input.dir);
    const hook: HookName = plan?.hook ?? "pre-push";
    const gate = stageGate(hook, input.stage);
    const verdict = plan?.verdicts[gate];
    if (verdict && !verdict.run) {
        appendStage(input.dir, heldRecord(input.stage, holdStage({ verdict, hook, argv: input.argv })));
        return 0;
    }

    const run = await runDecided({ plan, hook, gate, argv: input.argv });
    appendStage(input.dir, { stage: input.stage, ...run.record });
    return run.exitCode;
}

function seconds(ms: number): string {
    return `${(ms / 1000).toFixed(1)}s`;
}

/** One git lookup for the history line, bounded: the report runs in the hook's EXIT trap, after the verdict. */
function git(args: string[]): string {
    try {
        const run = spawnWithDeadline(["git", ...args], { timeoutMs: 10_000 });
        return run.exitCode === 0 ? run.stdout.toString().trim() : "";
    } catch (error) {
        out.printlnErr(`hook-stage: git ${args.join(" ")}: ${error instanceof Error ? error.message : error}`);
        return "";
    }
}

/** The ref and commit the push sends, from the hook's pre-push input; HEAD when the hook did not pass them. */
interface PushedRef {
    ref?: string;
    sha?: string;
}

function isStageRecord(value: unknown): value is StageRecord {
    return (
        typeof value === "object" &&
        value !== null &&
        "stage" in value &&
        typeof value.stage === "string" &&
        "startMs" in value &&
        typeof value.startMs === "number"
    );
}

function readStages(dir: string): StageRecord[] {
    const path = join(dir, "stages.jsonl");
    if (!existsSync(path)) {
        return [];
    }

    const records: StageRecord[] = [];
    for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) {
        const value: unknown = SafeJSON.parse(line);
        if (isStageRecord(value)) {
            records.push(value);
        }
    }

    return records;
}

function report(dir: string, hookExit: number, pushed: PushedRef = {}): void {
    const startedMs = Number(readFileSync(join(dir, "started"), "utf8"));
    const plan = readPlan(dir);
    const hook: HookName = plan?.hook ?? "pre-push";
    const stages = readStages(dir);
    stages.sort((a, b) => a.startMs - b.startMs);
    const endMs = Date.now();
    const cores = cpus().length;
    const held = stages.filter((s) => s.held !== undefined);

    if (plan?.profile !== false) {
        const header = ["stage", "wall", "cpu", "cpu%", "tree MB", "top process", "wait", "load", "exit"];
        const rows: string[][] = [];
        let lastEnd = startedMs;
        for (const s of stages) {
            if (s.held !== undefined) {
                rows.push([s.stage, "held", "", "", "", "", "", `${s.load1AtStart}`, "held"]);
                continue;
            }

            const wall = s.endMs - s.startMs;
            const cpu = s.userMs + s.systemMs;
            // A stage that started before the previous one ended runs in parallel with it: no wait.
            const wait = s.startMs >= lastEnd ? seconds(s.startMs - lastEnd) : "parallel";
            lastEnd = Math.max(lastEnd, s.endMs);
            rows.push([
                s.stage,
                seconds(wall),
                seconds(cpu),
                `${wall > 0 ? Math.round((cpu / wall) * 100) : 0}%`,
                s.peakTreeMB === null ? "not sampled" : `${s.peakTreeMB}`,
                s.peakProcess && s.peakProcessMB !== null
                    ? `${s.peakProcess.split("/").pop()} ${s.peakProcessMB} MB`
                    : "",
                wait,
                `${s.load1AtStart}`,
                `${s.exitCode}`,
            ]);
        }

        const totalCpu = stages.reduce((sum, s) => sum + s.userMs + s.systemMs, 0);
        const lines = [
            `── ${hook} profile (${cores} cores; cpu% is the share of one core) ──`,
            formatTable(rows, header, { maxColWidth: 40 }),
            `total ${seconds(endMs - startedMs)} wall, ${seconds(totalCpu)} cpu, ${seconds(endMs - lastEnd)} after the last stage`,
        ];
        for (const s of held) {
            lines.push(`  held by the power rules: ${s.stage} (${s.held})`);
        }

        out.println(lines.join("\n"));
    }

    recordHookRun({
        hook,
        outcome: hookExit === 0 ? "pass" : "fail",
        held: held.length,
        durationMs: endMs - startedMs,
    });
    const historyDir = join(dayLogsDir(), "pre-push");
    mkdirSync(historyDir, { recursive: true });
    const day = new Date().toLocaleDateString("sv-SE");
    const entry = {
        at: new Date(startedMs).toISOString(),
        wallMs: endMs - startedMs,
        exitCode: hookExit,
        cwd: process.cwd(),
        branch: pushed.ref?.replace(/^refs\/heads\//, "") || git(["rev-parse", "--abbrev-ref", "HEAD"]),
        head: pushed.sha?.slice(0, 10) || git(["rev-parse", "--short=10", "HEAD"]),
        cores,
        held: held.length,
        stages,
    };
    appendFileSync(join(historyDir, `${day}.jsonl`), `${SafeJSON.stringify(entry)}\n`);
    if (plan?.profile !== false) {
        out.println(`  (history: ${join(historyDir, `${day}.jsonl`)})`);
    }
}

/** `start`: the run folder on stdout; the held stages on stderr, because a held parallel guard says it only in its log. */
async function start(hook: HookName, profile: boolean): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "gt-hook-stage."));
    writeFileSync(join(dir, "started"), `${Date.now()}`);
    const plan = await safePlan(hook, profile);
    if (plan) {
        writeFileSync(join(dir, "plan.json"), SafeJSON.stringify(plan));
        const held = heldVerdicts(plan);
        if (held.length > 0) {
            out.printlnErr(
                [
                    `power: ${held.length} ${hook} stage(s) will not run:`,
                    ...held.map((v) => `  ${v.gate}: ${v.hold.reasons.join(" and ")}`),
                    `  ${HOOK_CALLER[hook].rerun} runs them anyway.`,
                ].join("\n")
            );
        }
    }

    out.println(dir);
}

/** The staged paths (deletions left out), for the rows that apply only to one folder. */
function stagedPaths(): string[] {
    const run = spawnWithDeadline(["git", "diff", "--cached", "--name-only", "--diff-filter=d"]);
    return run.stdout.toString().split("\n").filter(Boolean);
}

/** `sequence`: every row of the hook in order, in this process; the first failure ends the hook with its code. */
async function sequence(hook: HookName): Promise<number> {
    const started = Date.now();
    const rows: readonly SequenceRow[] = hook === "pre-commit" ? HOOK_SEQUENCES["pre-commit"] : [];
    const plan = await safePlan(hook, false);
    let staged: string[] | null = null;
    let held = 0;
    for (const row of rows) {
        if (row.onlyWhenStaged !== undefined) {
            staged ??= stagedPaths();
            const prefix = row.onlyWhenStaged;
            if (!staged.some((path) => path.startsWith(prefix))) {
                continue;
            }
        }

        out.println(`▶ ${row.title}...`);
        const gate = stageGate(hook, row.stage);
        const verdict = plan?.verdicts[gate];
        if (verdict && !verdict.run) {
            holdStage({ verdict, hook, argv: row.argv });
            held++;
            continue;
        }

        const run = await runDecided({ plan, hook, gate, argv: [...row.argv] });
        if (run.exitCode !== 0) {
            recordHookRun({ hook, outcome: "fail", held, durationMs: Date.now() - started });
            return run.exitCode;
        }
    }

    recordHookRun({ hook, outcome: "pass", held, durationMs: Date.now() - started });
    out.println(`✔ ${hook} passed${held > 0 ? ` (${held} stage(s) held by the power rules)` : ""}`);
    return 0;
}

/** `check`: one direct run of a package.json script under its run.* gate (lint:biome, lint:dashboard). */
function isRunGate(id: string): id is RunnableGateId {
    const info = gateInfo(id);
    return info?.family === "run" && Object.hasOwn(GATE_FAMILIES.run.members, info.member);
}

async function check(gate: string, argv: string[]): Promise<number> {
    if (!isRunGate(gate)) {
        out.printlnErr(`hook-stage check: "${gate}" is not a run.* gate`);
        return 2;
    }

    const result = await runGated({
        gate,
        caller: { where: "GenesisTools", command: argv.join(" ") },
        work: async (childEnv) => {
            const run = await spawnStage({ argv, childEnv, sample: false });
            return outcomeOf(run.record.exitCode, run.timedOut);
        },
    });
    return exitCodeOf(result);
}

const USAGE =
    "usage: hook-stage.ts start <hook> [--no-profile] | run <dir> <stage> -- <command...> | report <dir> [exit code] [ref] [sha] | sequence <hook> | check <gate> -- <command...>";

async function main(argv: string[]): Promise<number> {
    const [command, ...rest] = argv;
    if (command === "start") {
        // The hook of old called `start` with no name.
        const name = rest[0] && !rest[0].startsWith("--") ? rest[0] : "pre-push";
        if (!isHookName(name)) {
            out.printlnErr(USAGE);
            return 2;
        }

        await start(name, !rest.includes("--no-profile"));
        return 0;
    }

    if (command === "run") {
        const [dir, stage, separator, ...cmd] = rest;
        if (!dir || !stage || separator !== "--" || cmd.length === 0) {
            out.printlnErr(USAGE);
            return 2;
        }

        return await runStage({ dir, stage, argv: cmd });
    }

    if (command === "report") {
        const [dir, exit, ref, sha] = rest;
        if (!dir) {
            out.printlnErr(USAGE);
            return 2;
        }

        try {
            report(dir, Number(exit ?? 0), { ref, sha });
        } finally {
            // The run's folder only fed this report; the day's history line is the record.
            rmSync(dir, { recursive: true, force: true });
        }

        return 0;
    }

    if (command === "sequence") {
        const name = rest[0] ?? "";
        // A hook with no rows (pre-push) would run nothing and report a pass.
        if (!isHookName(name) || !Object.hasOwn(HOOK_SEQUENCES, name)) {
            out.printlnErr(USAGE);
            return 2;
        }

        return await sequence(name);
    }

    if (command === "check") {
        const [gate, separator, ...cmd] = rest;
        if (!gate || separator !== "--" || cmd.length === 0) {
            out.printlnErr(USAGE);
            return 2;
        }

        return await check(gate, cmd);
    }

    out.printlnErr(USAGE);
    return 2;
}

if (import.meta.main) {
    process.exit(await main(process.argv.slice(2)));
}
