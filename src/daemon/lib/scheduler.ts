import { GATE_NAMES } from "@app/power/lib/gates";
import { withTimeout } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { dispatchNotification } from "@genesiscz/utils/notifications";
import {
    assumeNobodyThere,
    createPowerStore,
    decide,
    decisionEnv,
    emptySnapshot,
    failedSnapshot,
    type GateCaller,
    type GateId,
    type GateOverrides,
    type GateVerdict,
    type HeldVerdict,
    neededSignals,
    noteAnswers,
    type PowerAnswers,
    type PowerInputs,
    type PowerStore,
    readOverrides,
    readPowerMemory,
    reportHold,
    waitingGates,
} from "@genesiscz/utils/power";
import { type PowerSignalName, readPowerSignals } from "@genesiscz/utils/power/signals";
import type { PowerSnapshot } from "@genesiscz/utils/power/snapshot";
import { wakefulSleep } from "@genesiscz/utils/wakeful";
import { daemonGateId, IN_USE_HOLD_LIMIT_MS, loadConfig, POWER_RECHECK_MS, withLegacyMinimums } from "./config";
import { computeNextRunAt, parseInterval } from "./interval";
import { listRunsForTask } from "./log-reader";
import { latestSlotAtOrBefore, missedRunOf, PRIORITY_RANK, planAfterRun, planDueRun, priorityOf } from "./missed-run";
import { pruneTaskRunLogs } from "./retention";
import { runTask } from "./runner";
import type { DaemonTask, RunContext, RunReason, TaskState } from "./types";
import { isFullWake, WAKE_CHECK_TIMEOUT_MS } from "./wake";

export { IN_USE_HOLD_LIMIT_MS, POWER_RECHECK_MS };

const { log } = logger.scoped("daemon");

/** Exit code when the wedge watchdog fires — launchd (KeepAlive) respawns a fresh daemon. */
export const EXIT_WEDGED = 86;
/** Exit code when the per-tick pidfile ownership check fails (a usurper owns the scope). */
export const EXIT_OWNERSHIP_LOST = 87;
/** How long after the first SIGTERM/SIGINT the daemon force-exits if the loop never unwound. */
export const HARD_EXIT_GRACE_MS = 20_000;
/** Bound on one tick's power read (every signal the due tasks' rules need, read once). */
export const POWER_CHECK_TIMEOUT_MS = 10_000;
/** Watchdog sampling interval. */
export const WATCHDOG_INTERVAL_MS = 60_000;
/** Loop silence beyond this = wedged (the loop must tick at least every 60s by design). */
export const WEDGE_THRESHOLD_MS = 5 * 60_000;
/** Bound on config loading so a stalled read surfaces as a loop failure, not an eternal await. */
export const LOAD_CONFIG_TIMEOUT_MS = 15_000;
/** A task that keeps failing gets one banner, then a reminder this often while the streak lasts. */
export const FAILURE_REMINDER_MS = 6 * 3_600_000;

/** Notification dispatch seam — tests inject a no-op so `bun test` never fires real banners. */
export type NotifyFn = typeof dispatchNotification;
/** Task-runner seam — tests inject a stub instead of `mock.module("./runner")`, which is
 *  process-global in bun and leaks into every later test file (it made runner.test.ts see
 *  the mock and fail suite-only). */
export type RunTaskFn = typeof runTask;
/** Config-loader seam — same rationale as RunTaskFn (a `mock.module("./config")` would leak). */
export type LoadConfigFn = typeof loadConfig;

/**
 * Resilience seams for runSchedulerLoop, born from the Jul 3/6 incident
 * (wedged-but-alive scheduler, unkillable by SIGTERM, zombies after pidfile
 * theft). Every threshold is overridable so tests exercise the paths without
 * minute-long sleeps; `exit` exists because process.exit is untestable.
 */
export type SchedulerResilienceOptions = {
    /** Per-tick ownership check; false = a usurper owns the pidfile, self-terminate. */
    verifyOwnership?: () => boolean;
    hardExitGraceMs?: number;
    watchdogIntervalMs?: number;
    wedgeThresholdMs?: number;
    loadConfigTimeoutMs?: number;
    /** Test seam: how often wakefulSleep re-reads shouldAbort while the loop is idle. */
    wakefulTickMs?: number;
    /** Test seam for process.exit. */
    exit?: (code: number) => void;
    /** Test seam for notifications (threaded through to task runs). */
    notify?: NotifyFn;
    /** Test seam for the task runner (threaded through to task runs). */
    runTask?: RunTaskFn;
    /** Test seam for config loading. */
    loadConfig?: LoadConfigFn;
    /** Test seam for the full-wake check an `on-wake` catch-up waits for. */
    fullWake?: () => Promise<boolean>;
    /** Power-rules seam: tests pass fixed rules and pauses instead of reading the GenesisTools config. */
    powerInputs?: () => PowerInputs;
    /** Power-read seam: tests pass a fixed reading instead of running `ioreg` and `pmset`. */
    readPowerSignals?: (names: PowerSignalName[]) => Promise<PowerSnapshot>;
    /** Override seam (GT_POWER, CI, GT_POWER_DECIDED): tests pin it, so a run on CI still sees holds. */
    powerOverrides?: () => GateOverrides;
};

/** Scheduler's scoped logger — exported for tests that spy on log calls. */
export const daemonLog = log;

function jitteredNow(taskName: string): Date {
    let hash = 0;

    for (let i = 0; i < taskName.length; i++) {
        hash = (hash * 31 + taskName.charCodeAt(i)) >>> 0;
    }

    return new Date(Date.now() + (hash % 2000));
}

export { jitteredNow };

export function logSchedulerHeartbeat(sleepMs: number, activeTasks: number): void {
    log.debug({ sleepMs, activeTasks }, "[daemon] scheduler tick");
}

export function logSchedulerLoopFailure(err: unknown, consecutiveFailures: number): void {
    const timestamp = new Date().toISOString();
    log.error(
        { err, consecutiveFailures, timestamp },
        "[daemon] scheduler loop iteration failed; retrying after backoff"
    );
}

/**
 * `Storage.getConfig` reads the file without a lock, so a timeout here is a stalled read or a starved
 * process (the daemon runs as a Background job; on 2026-10-10 its timers fired 15-80 s late under load).
 */
function loadConfigTimeoutError(timeoutMs: number): Error {
    return new Error(
        `loadConfig timed out after ${timeoutMs}ms (the read takes no lock: it stalled, or the daemon was starved of CPU or I/O)`
    );
}

export async function runSchedulerLoop(
    logsBaseDir: string,
    resilience: SchedulerResilienceOptions = {}
): Promise<void> {
    let running = true;
    const activeRuns = new Set<string>();
    const taskStates = new Map<string, TaskState>();

    const hardExitGraceMs = resilience.hardExitGraceMs ?? HARD_EXIT_GRACE_MS;
    const watchdogIntervalMs = resilience.watchdogIntervalMs ?? WATCHDOG_INTERVAL_MS;
    const wedgeThresholdMs = resilience.wedgeThresholdMs ?? WEDGE_THRESHOLD_MS;
    const loadConfigTimeoutMs = resilience.loadConfigTimeoutMs ?? LOAD_CONFIG_TIMEOUT_MS;
    const wakefulTickMs = resilience.wakefulTickMs;
    const exit = resilience.exit ?? ((code: number) => process.exit(code));
    const notify = resilience.notify ?? dispatchNotification;
    const runTaskImpl = resilience.runTask ?? runTask;
    const loadConfigImpl = resilience.loadConfig ?? loadConfig;
    const fullWakeImpl = resilience.fullWake ?? isFullWake;
    let powerStore: PowerStore | null = null;
    const powerInputsImpl =
        resilience.powerInputs ??
        (() => {
            powerStore ??= createPowerStore();
            return powerStore.read();
        });
    const readPowerSignalsImpl = resilience.readPowerSignals ?? readPowerSignals;
    const powerOverridesImpl = resilience.powerOverrides ?? readOverrides;

    // Jul 6 incident: the old `process.once` handler only flipped `running`,
    // so a loop wedged inside an await made the daemon unkillable by SIGTERM
    // (the flag was never re-read). Now the first signal flips the flag AND
    // arms an unref'd hard-exit timer; a second signal exits immediately.
    let signalCount = 0;
    let hardExitTimer: ReturnType<typeof setTimeout> | null = null;

    const shutdown = (signal: string) => () => {
        signalCount++;

        if (signalCount > 1) {
            log.error({ signal }, "[daemon] repeated shutdown signal; exiting immediately");
            exit(1);
            return;
        }

        running = false;
        log.info({ signal, graceMs: hardExitGraceMs }, "[daemon] shutdown requested");
        hardExitTimer = setTimeout(() => {
            log.error(
                { signal, graceMs: hardExitGraceMs },
                "[daemon] loop did not unwind within the shutdown grace; force-exiting"
            );
            exit(1);
        }, hardExitGraceMs);
        hardExitTimer.unref();
    };

    const onSigterm = shutdown("SIGTERM");
    const onSigint = shutdown("SIGINT");
    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);

    // Wedge watchdog (Jul 6 incident: the scheduler went silent for 2 days
    // while the process stayed "running"). The loop must tick at least every
    // 60s by construction; sustained silence means a body await hung — exit
    // with a distinct code and let launchd's KeepAlive respawn a fresh daemon.
    //
    // Silence only counts while the process could run. During macOS sleep (and between the short
    // DarkWakes of Maintenance Sleep) neither the loop nor this timer runs, yet the wall clock moves
    // on, so the first sample after a wake read 8-14 min of "silence" and killed a healthy daemon
    // (2026-10-06 15:30 and 20:03, 2026-10-11 21:32 UTC, each in the first seconds of a DarkWake).
    // A sample that arrives more than one interval late measures that gap; it is credited to the
    // loop, so a real hang still trips after `wedgeThresholdMs` of time the process was running.
    let lastTickAt = Date.now();
    let lastSampleAt = lastTickAt;
    const watchdog = setInterval(() => {
        const sampledAt = Date.now();
        const lateMs = sampledAt - lastSampleAt - watchdogIntervalMs;
        lastSampleAt = sampledAt;

        if (!running) {
            return;
        }

        if (lateMs > watchdogIntervalMs) {
            lastTickAt = Math.min(sampledAt, lastTickAt + lateMs);
            log.info(
                { suspendedMs: lateMs, watchdogIntervalMs },
                "[daemon] watchdog sampled late (process suspended); the gap is not counted as scheduler silence"
            );
        }

        const silentMs = sampledAt - lastTickAt;

        if (silentMs > wedgeThresholdMs) {
            log.error(
                { silentMs, wedgeThresholdMs },
                "[daemon] scheduler wedged (no tick within threshold); exiting for launchd respawn"
            );
            exit(EXIT_WEDGED);
        }
    }, watchdogIntervalMs);
    watchdog.unref();

    try {
        log.info({ logsBaseDir }, "[daemon] scheduler started");

        await initializeTaskStates(taskStates, logsBaseDir, loadConfigTimeoutMs, loadConfigImpl);

        let consecutiveLoopFailures = 0;

        while (running) {
            lastTickAt = Date.now();

            try {
                // Jul 3 zombie class: a daemon whose pidfile was stolen must
                // not keep running as an untracked duplicate scheduler.
                if (resilience.verifyOwnership && !resilience.verifyOwnership()) {
                    log.error("[daemon] pidfile ownership lost (usurped or removed); exiting");
                    exit(EXIT_OWNERSHIP_LOST);
                    return;
                }

                const config = await withTimeout(
                    loadConfigImpl(),
                    loadConfigTimeoutMs,
                    loadConfigTimeoutError(loadConfigTimeoutMs)
                );
                const now = new Date();

                syncTaskStates(taskStates, config.tasks);

                // Asked only while an `on-wake` task is due, since the check costs a process spawn.
                const fullWake = waitsForWake(config.tasks, taskStates, now)
                    ? await withTimeout(
                          fullWakeImpl(),
                          WAKE_CHECK_TIMEOUT_MS,
                          new Error("the full-wake check timed out")
                      )
                    : true;

                // The rules are read while a task is due; the power only when a due task's rule needs it.
                const due = dueTasks({ tasks: config.tasks, taskStates, activeRuns, now });
                const waiting = due.length === 0 ? [] : waitingGates(readPowerMemory());
                const power =
                    due.length === 0
                        ? null
                        : await readTickPower({
                              tasks: due,
                              jobs: waiting.filter(isJobGate),
                              now,
                              inputs: powerInputsImpl,
                              overrides: powerOverridesImpl,
                              readSignals: readPowerSignalsImpl,
                          });

                // With nothing due there is no reading, and a task that was switched off still leaves the memory.
                await noteAnswers(
                    power === null
                        ? {
                              verdicts: [],
                              snapshot: emptySnapshot(now.getTime()),
                              now: now.getTime(),
                              tasks: switchedOnGates(config.tasks),
                          }
                        : tickAnswers({ tasks: config.tasks, taskStates, waiting, power, now, fullWake })
                );

                dispatchDueTasks({
                    tasks: config.tasks,
                    taskStates,
                    activeRuns,
                    logsBaseDir,
                    now,
                    notify,
                    runTask: runTaskImpl,
                    fullWake,
                    power,
                });

                const sleepMs = getNextWakeupMs(taskStates, config.tasks);
                logSchedulerHeartbeat(sleepMs, activeRuns.size);
                await wakefulSleep(sleepMs, {
                    tickMs: wakefulTickMs,
                    shouldAbort: () => !running,
                    onWallClockJump: ({ elapsedMs, expectedMs }) => {
                        log.info(
                            { elapsedMs, expectedMs },
                            "[daemon] wall-clock jumped (likely wake from sleep/hibernate); resuming scheduler"
                        );
                    },
                });
                consecutiveLoopFailures = 0;
            } catch (err) {
                consecutiveLoopFailures++;
                logSchedulerLoopFailure(err, consecutiveLoopFailures);
                await wakefulSleep(5000, { tickMs: wakefulTickMs, shouldAbort: () => !running });
            }
        }

        if (activeRuns.size > 0) {
            log.info(
                { activeCount: activeRuns.size, activeTasks: [...activeRuns] },
                "[daemon] waiting for active runs"
            );
            const deadline = Date.now() + 30_000;

            while (activeRuns.size > 0 && Date.now() < deadline) {
                await Bun.sleep(500);
            }

            if (activeRuns.size > 0) {
                log.warn({ remaining: [...activeRuns] }, "[daemon] timed out waiting for active runs");
            }
        }

        log.info("[daemon] scheduler stopped");
    } finally {
        process.off("SIGTERM", onSigterm);
        process.off("SIGINT", onSigint);
        clearInterval(watchdog);

        if (hardExitTimer !== null) {
            clearTimeout(hardExitTimer);
        }
    }
}

/** The enabled tasks due now that are not running, in start order (priority, stable within a priority). */
export function dueTasks(input: {
    tasks: DaemonTask[];
    taskStates: Map<string, TaskState>;
    activeRuns: Set<string>;
    now: Date;
}): DaemonTask[] {
    return input.tasks
        .filter((task) => {
            const state = input.taskStates.get(task.name);
            return (
                task.enabled && !input.activeRuns.has(task.name) && state !== undefined && input.now >= state.nextRunAt
            );
        })
        .sort((a, b) => PRIORITY_RANK[priorityOf(a)] - PRIORITY_RANK[priorityOf(b)]);
}

/** One tick's power rules, overrides and reading, shared by every due task's decision. */
export interface TickPower {
    inputs: PowerInputs;
    overrides: GateOverrides;
    /** Only the signals a due task's rule needs; empty when no rule needs one. */
    snapshot: PowerSnapshot;
}

let warnedPowerProblems = false;

/**
 * Reads the rules once, then every power signal the due tasks' rules need in one read with a deadline. A task
 * without a rule (or with an open, paused or forced gate) needs no signal, so a tick where no due task has a rule
 * and no job waits spawns nothing. A failed or late read gives a reading whose signals failed: those rules let the run start.
 */
export async function readTickPower(input: {
    tasks: readonly DaemonTask[];
    /** Jobs that wait, as the change log says: nobody asks again for a job before its next start. */
    jobs?: readonly GateId[];
    now: Date;
    inputs: () => PowerInputs;
    overrides: () => GateOverrides;
    readSignals: (names: PowerSignalName[]) => Promise<PowerSnapshot>;
    timeoutMs?: number;
}): Promise<TickPower> {
    const read = input.inputs();
    // A battery minimum the migration has not moved yet still holds, as the rule it will become.
    const inputs = { ...read, policy: withLegacyMinimums(read.policy, input.tasks) };
    const overrides = input.overrides();
    const at = input.now.getTime();
    if (!warnedPowerProblems && inputs.problems.length > 0) {
        warnedPowerProblems = true;
        log.warn({ problems: inputs.problems }, "[daemon] power rules: some entries are ignored");
    }

    const names = new Set<PowerSignalName>();
    for (const gate of [...input.tasks.map((task) => daemonGateId(task.name)), ...(input.jobs ?? [])]) {
        const plan = { gate, inputs, overrides, now: at };
        for (const name of neededSignals(plan)) {
            names.add(name);
        }
    }

    if (names.size === 0) {
        return { inputs, overrides, snapshot: emptySnapshot(at) };
    }

    const timeoutMs = input.timeoutMs ?? POWER_CHECK_TIMEOUT_MS;
    const snapshot = await withTimeout(
        input.readSignals([...names]),
        timeoutMs,
        new Error(`the power read timed out after ${timeoutMs} ms`)
    ).catch((err: unknown) => {
        log.warn({ err, signals: [...names] }, "[daemon] power read failed; the rules that need it let runs start");
        return failedSnapshot({ names, at, reason: err instanceof Error ? err.message : String(err) });
    });
    return { inputs, overrides, snapshot };
}

/**
 * Defers a held run by POWER_RECHECK_MS and says the hold (stderr, day log, `gate.held`). Retries are untouched, and the
 * run stays the pending one of its slot (`powerHeld`, `slotAt`, its planned `reason`), so the recheck never treats the
 * delay as a missed run, a held catch-up still waits for a full wake, and an interval keeps its cadence.
 */
function holdRun(input: {
    task: DaemonTask;
    state: TaskState;
    verdict: HeldVerdict;
    reason: RunReason;
    now: Date;
    onHold: (verdict: HeldVerdict, caller: GateCaller) => void;
}): void {
    const { task, state, verdict, now } = input;
    // The run after it is planned from the regular time, not from the recheck.
    state.slotAt = state.slotAt ?? state.nextRunAt;
    state.reason = input.reason === "scheduled" ? undefined : input.reason;

    // Not later than the moment from which the use of the Mac holds it no more.
    const limit = state.slotAt.getTime() + IN_USE_HOLD_LIMIT_MS;
    const recheck = now.getTime() + POWER_RECHECK_MS;
    state.nextRunAt = new Date(limit > now.getTime() ? Math.min(limit, recheck) : recheck);
    state.powerHeld = true;
    input.onHold(verdict, {
        where: `daemon task ${task.name}`,
        command: task.command,
        retryAt: state.nextRunAt.getTime(),
    });
    log.info(
        {
            task: task.name,
            gate: verdict.gate,
            reasons: verdict.hold.reasons,
            origin: verdict.hold.rule.origin.kind,
            until: state.nextRunAt.toISOString(),
        },
        "[daemon] run deferred by the power rules"
    );
}

/** The last time on an interval's cadence, counted from `slot`, that is not after `now`. */
function lastSlot(slot: Date, intervalMs: number, now: Date): Date {
    const passed = Math.floor((now.getTime() - slot.getTime()) / intervalMs);
    return new Date(slot.getTime() + passed * intervalMs);
}

/** An enabled `on-wake` task is due now, so this tick has to know whether the Mac is fully awake. */
function waitsForWake(tasks: DaemonTask[], taskStates: Map<string, TaskState>, now: Date): boolean {
    return tasks.some((task) => {
        const state = taskStates.get(task.name);
        return task.enabled && missedRunOf(task).mode === "on-wake" && state !== undefined && now >= state.nextRunAt;
    });
}

export function dispatchDueTasks(options: {
    tasks: DaemonTask[];
    taskStates: Map<string, TaskState>;
    activeRuns: Set<string>;
    logsBaseDir: string;
    now?: Date;
    /** Notification seam — tests MUST pass a no-op so `bun test` never fires real banners. */
    notify?: NotifyFn;
    /** Task-runner seam — tests inject a stub here instead of a leaking `mock.module`. */
    runTask?: RunTaskFn;
    /** The Mac is fully awake, not in a DarkWake. Only an `on-wake` catch-up waits for it. Default: true. */
    fullWake?: boolean;
    /** This tick's power rules and reading; null: no rule is applied and every due task starts. */
    power?: TickPower | null;
    /** Hold seam: tests capture the hold instead of printing it and recording `gate.held`. */
    onHold?: (verdict: HeldVerdict, caller: GateCaller) => void;
}): void {
    const {
        tasks,
        taskStates,
        activeRuns,
        logsBaseDir,
        now = new Date(),
        notify = dispatchNotification,
        runTask: runTaskImpl = runTask,
        fullWake = true,
        power = null,
        onHold = reportHold,
    } = options;

    // Several tasks due in one tick start in priority order (stable within a priority).
    const due = dueTasks({ tasks, taskStates, activeRuns, now });

    for (const task of due) {
        const state = taskStates.get(task.name);

        if (!state) {
            continue;
        }

        const plan = planDueRun({ task, state, now, fullWake });

        if (plan.action === "defer") {
            state.slotAt = state.slotAt ?? state.nextRunAt;
            state.nextRunAt = plan.until;
            state.reason = plan.reason;
            state.powerHeld = undefined;
            state.retryQueue = plan.retryQueue ?? state.retryQueue;
            log.info(
                { task: task.name, until: plan.until.toISOString(), slot: state.slotAt.toISOString(), why: plan.why },
                "[daemon] missed run deferred"
            );
            continue;
        }

        if (plan.action === "skip") {
            log.info({ task: task.name, next: plan.next.toISOString(), why: plan.why }, "[daemon] missed run skipped");
            state.nextRunAt = plan.next;
            state.slotAt = plan.next;
            state.reason = undefined;
            state.powerHeld = undefined;
            state.retryQueue = undefined;
            continue;
        }

        const verdict = power === null ? null : decideTask({ task, state, power, now });

        if (verdict !== null && !verdict.run) {
            holdRun({ task, state, verdict, reason: plan.reason, now, onHold });
            continue;
        }

        activeRuns.add(task.name);
        state.running = true;
        const heldSlot = state.powerHeld ? state.slotAt : undefined;
        state.powerHeld = undefined;
        const scheduledAt = state.nextRunAt;
        const context: RunContext = {
            reason: plan.reason,
            priority: plan.priority,
            scheduledFor: plan.scheduledFor,
            // The child and its nested gates (GenesisClaude jobs, checks) take this decision instead of asking again.
            ...(verdict !== null ? { env: decisionEnv(verdict, now.getTime()) } : {}),
        };
        let ok = false;

        executeTask(task, logsBaseDir, notify, runTaskImpl, { state, at: now.getTime() }, context)
            .then((succeeded) => {
                ok = succeeded;
            })
            .catch((err) => {
                log.error({ err, task: task.name }, "[daemon] task execution error");
            })
            .finally(() => {
                activeRuns.delete(task.name);
                const s = taskStates.get(task.name);

                if (s) {
                    s.running = false;

                    try {
                        const parsed = parseInterval(task.every);

                        if (parsed.isTimeOfDay) {
                            const after = planAfterRun({ task, state: s, ok, now: new Date() });
                            s.nextRunAt = after.nextRunAt;
                            s.reason = after.reason === "scheduled" ? undefined : after.reason;
                            s.slotAt = after.slotAt;
                            s.retryQueue = after.retryQueue;
                        } else {
                            const from = heldSlot ? lastSlot(heldSlot, parsed.intervalMs, now) : scheduledAt;
                            const next = computeNextRunAt(parsed, from);
                            s.nextRunAt = next < new Date() ? new Date() : next;
                            s.slotAt = undefined;
                        }
                    } catch (err) {
                        s.nextRunAt = new Date(Date.now() + 60_000);
                        log.error(
                            { err, task: task.name, every: task.every },
                            "[daemon] invalid task interval; deferring 60s"
                        );
                    }
                }
            });
    }
}

/**
 * The task's gate `daemon.<name>`: its rule (an unmigrated battery minimum included), else the tooling default. A run
 * that waited IN_USE_HOLD_LIMIT_MS is decided as if nobody used the Mac; its battery conditions still hold it.
 */
function decideTask(input: { task: DaemonTask; state: TaskState; power: TickPower; now: Date }): GateVerdict {
    const verdict = answerOf({ ...input, gate: daemonGateId(input.task.name) });
    if (verdict.run && verdict.why.kind === "power-unknown") {
        log.warn(
            { task: input.task.name, reasons: verdict.why.reasons },
            "[daemon] could not read the power state; the run starts"
        );
    }

    return verdict;
}

function answerOf(input: { gate: GateId; state?: TaskState; power: TickPower; now: Date }): GateVerdict {
    const { state, power } = input;
    // From the slot at every decision, the first one too: a run whose slot is that old has missed its day already.
    const waitedMs = state?.slotAt ? input.now.getTime() - state.slotAt.getTime() : 0;
    return decide({
        gate: input.gate,
        inputs: power.inputs,
        snapshot: waitedMs >= IN_USE_HOLD_LIMIT_MS ? assumeNobodyThere(power.snapshot) : power.snapshot,
        overrides: power.overrides,
        now: input.now.getTime(),
    });
}

const switchedOnGates = (tasks: readonly DaemonTask[]) =>
    new Set<string>(tasks.filter((task) => task.enabled).map((task) => daemonGateId(task.name)));

const isJobGate = (gate: string): gate is `job.${string}` => gate.startsWith("job.");

/**
 * What the rules say now about every background task and every job, for the change log. It uses the reading of this tick
 * and reads nothing more; a gate that needs another fact has no answer.
 *
 * Somebody at the Mac holds only work whose time has come: a task that runs at 04:30 does not wait at noon. So the
 * presence counts for a task that is due or that the daemon holds, and for a job that waits. A missed run that this
 * tick skips or defers never reaches the rules, so it waits for nobody. The battery and the heat count for all,
 * because one line then names everything that a change of them stops.
 */
export function tickAnswers(input: {
    tasks: readonly DaemonTask[];
    taskStates: ReadonlyMap<string, TaskState>;
    /** The gates that wait, as the change log says. */
    waiting: readonly string[];
    power: TickPower;
    now: Date;
    /** As `dispatchDueTasks` takes it. Default: true. */
    fullWake?: boolean;
}): PowerAnswers {
    const { taskStates, power, now, fullWake = true } = input;
    const quiet = { ...power, snapshot: assumeNobodyThere(power.snapshot) };
    const tasks = input.tasks.filter((task) => task.enabled);
    const waitingJobs = input.waiting.filter(isJobGate);
    const jobs = new Set([...GATE_NAMES.map(({ id }) => id).filter(isJobGate), ...waitingJobs]);

    return {
        verdicts: [
            ...tasks.map((task) => {
                const state = taskStates.get(task.name);
                const itsTimeCame =
                    state !== undefined &&
                    !state.running &&
                    (state.powerHeld === true || state.nextRunAt <= now) &&
                    planDueRun({ task, state, now, fullWake }).action === "run";
                return answerOf({ gate: daemonGateId(task.name), state, power: itsTimeCame ? power : quiet, now });
            }),
            ...[...jobs].map((gate) => answerOf({ gate, power: waitingJobs.includes(gate) ? power : quiet, now })),
        ],
        snapshot: power.snapshot,
        now: now.getTime(),
        tasks: switchedOnGates(tasks),
    };
}

/** Runs a task with its retries; true when an attempt succeeded. */
async function executeTask(
    task: DaemonTask,
    logsBaseDir: string,
    notify: NotifyFn,
    runTaskImpl: RunTaskFn,
    streak: StreakContext,
    context: RunContext
): Promise<boolean> {
    try {
        return await runAttempts(task, logsBaseDir, notify, runTaskImpl, streak, context);
    } finally {
        // Not awaited: the task stays in `activeRuns` until this function returns, and a prune on a throttled
        // disk took up to 82 s, which would push the task's next run back by as much. Overlapping prunes of one
        // task join each other inside `pruneTaskRunLogs`.
        if (task.retention) {
            void pruneTaskRunLogs(logsBaseDir, task.name, task.retention).catch((err) => {
                log.warn({ err, task: task.name }, "[daemon] retention prune failed");
            });
        }
    }
}

interface StreakContext {
    state: TaskState;
    /** When this run was dispatched, epoch ms. */
    at: number;
}

async function runAttempts(
    task: DaemonTask,
    logsBaseDir: string,
    notify: NotifyFn,
    runTaskImpl: RunTaskFn,
    { state, at }: StreakContext,
    context: RunContext
): Promise<boolean> {
    const maxAttempts = task.retries + 1;

    const notifyProgress = task.notify === undefined || task.notify === true;
    const notifyFailure = task.notify !== false;

    if (notifyProgress) {
        notify({
            app: "daemon",
            title: "Daemon",
            subtitle: task.name,
            message: "Task started",
        });
    }

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        log.info(
            {
                task: task.name,
                attempt,
                maxAttempts,
                timeoutMs: task.timeoutMs,
                notify: task.notify ?? true,
                reason: context.reason,
                priority: context.priority,
            },
            "[daemon] running task"
        );

        const result = await runTaskImpl(task, attempt, logsBaseDir, context);

        if (result.exitCode === 0) {
            log.info(
                { task: task.name, duration_ms: result.duration_ms, logFile: result.logFile },
                "[daemon] task completed"
            );

            state.failureStreak = undefined;

            if (notifyProgress) {
                notify({
                    app: "daemon",
                    title: "Daemon",
                    subtitle: task.name,
                    message: `Completed in ${formatDurationShort(result.duration_ms)}`,
                });
            }

            return true;
        }

        log.warn(
            { task: task.name, exitCode: result.exitCode, attempt, maxAttempts, logFile: result.logFile },
            "[daemon] task failed"
        );

        if (attempt < maxAttempts) {
            const backoffMs = Math.min(2 ** attempt * 1000, 60_000);
            log.info({ task: task.name, backoffMs }, "[daemon] retrying task after backoff");
            await Bun.sleep(backoffMs);
        }
    }

    const streak = state.failureStreak ?? { count: 0, notifiedAt: 0 };
    streak.count += 1;
    state.failureStreak = streak;

    // One banner per streak, then a reminder: a task that fails every 15 minutes for a day is one
    // problem, and 38 identical banners (observed 2026-10-05) hide every other message.
    const first = streak.count === 1;

    if (notifyFailure && (first || at - streak.notifiedAt >= FAILURE_REMINDER_MS)) {
        streak.notifiedAt = at;
        notify({
            app: "daemon",
            title: "Daemon",
            subtitle: task.name,
            message: first
                ? `Failed after ${maxAttempts} attempt${maxAttempts > 1 ? "s" : ""}, retries exhausted`
                : `Still failing: ${streak.count} runs in a row, retries exhausted`,
        });
    } else if (notifyFailure) {
        log.info(
            { task: task.name, streak: streak.count },
            "[daemon] failure banner skipped, the streak was announced"
        );
    }

    return false;
}

async function initializeTaskStates(
    taskStates: Map<string, TaskState>,
    logsBaseDir: string,
    loadConfigTimeoutMs: number = LOAD_CONFIG_TIMEOUT_MS,
    loadConfigImpl: LoadConfigFn = loadConfig
): Promise<void> {
    const config = await withTimeout(
        loadConfigImpl(),
        loadConfigTimeoutMs,
        loadConfigTimeoutError(loadConfigTimeoutMs)
    );

    for (const task of config.tasks) {
        const parsed = parseInterval(task.every);
        const runs = listRunsForTask(logsBaseDir, task.name, 1);
        const now = new Date();
        let nextRunAt: Date;
        let slotAt: Date | undefined;

        if (runs.length > 0) {
            const lastRun = new Date(runs[0].startedAt);
            nextRunAt = computeNextRunAt(parsed, lastRun);

            if (nextRunAt < now && parsed.isTimeOfDay) {
                // A slot passed while the daemon was down: keep the latest one, so the dispatch sees it as missed and
                // applies the task's missed-run policy (one catch-up, however many slots passed).
                nextRunAt = latestSlotAtOrBefore(parsed, now);
            } else if (nextRunAt < now) {
                nextRunAt = now;
            }

            slotAt = parsed.isTimeOfDay ? nextRunAt : undefined;
        } else {
            nextRunAt = jitteredNow(task.name);
        }

        taskStates.set(task.name, { nextRunAt, attemptCount: 0, running: false, slotAt });
        log.debug({ task: task.name, nextRunAt: nextRunAt.toISOString() }, "[daemon] initialized task state");
    }
}

function syncTaskStates(taskStates: Map<string, TaskState>, tasks: DaemonTask[]): void {
    const taskNames = new Set(tasks.map((t) => t.name));

    for (const name of taskStates.keys()) {
        if (!taskNames.has(name)) {
            taskStates.delete(name);
        }
    }

    for (const task of tasks) {
        if (!taskStates.has(task.name)) {
            taskStates.set(task.name, {
                nextRunAt: jitteredNow(task.name),
                attemptCount: 0,
                running: false,
            });
        }
    }
}

function getNextWakeupMs(taskStates: Map<string, TaskState>, tasks: DaemonTask[]): number {
    const now = Date.now();
    let earliest = 60_000;

    for (const task of tasks) {
        if (!task.enabled) {
            continue;
        }

        const state = taskStates.get(task.name);

        if (!state || state.running) {
            continue;
        }

        const ms = state.nextRunAt.getTime() - now;

        if (ms < earliest) {
            earliest = ms;
        }
    }

    return Math.min(Math.max(earliest, 1000), 60_000);
}

function formatDurationShort(ms: number): string {
    if (ms < 1000) {
        return `${ms}ms`;
    }

    if (ms < 60_000) {
        return `${(ms / 1000).toFixed(1)}s`;
    }

    return `${(ms / 60_000).toFixed(1)}m`;
}
