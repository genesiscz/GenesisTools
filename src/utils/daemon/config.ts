import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { logger } from "@genesiscz/utils/logger";
import {
    checkGateKey,
    createPowerStore,
    type GateId,
    type GateKey,
    type GateKeyCheck,
    type GateRule,
    type PowerPolicy,
    type PowerStore,
    withSeededGates,
} from "@genesiscz/utils/power";
import { genesisToolsDir } from "@genesiscz/utils/storage/root";
import { Storage } from "@genesiscz/utils/storage/storage";
import { parseInterval } from "./interval";
import { timeOnDay } from "./missed-run";
import { isValidTaskName } from "./run-log-name";
import {
    type DaemonConfig,
    type DaemonTask,
    MISSED_RUN_MODES,
    type MissedRunPolicy,
    TASK_PRIORITIES,
    type TaskPriority,
} from "./types";

// Resolved lazily per call — a module-level instance captures the storage
// base dir at import time, which bypasses GENESIS_TOOLS_HOME overrides set
// later (the per-file test sandbox trips its real-path guard exactly this
// way when another test file imported us first).
function getStorage(): Storage {
    return new Storage("daemon");
}

function resolveBaseDir(): string {
    const override = env.getTrimmed("GENESIS_TOOLS_DAEMON_DIR");

    if (override) {
        return override;
    }

    return genesisToolsDir("daemon");
}

export function getLogsBaseDir(): string {
    return join(resolveBaseDir(), "logs");
}

export function getPidFile(): string {
    return join(resolveBaseDir(), "daemon.pid");
}

/**
 * The parent of every run's working folder. Each run starts in an empty folder of its own below it (`runTask`), which
 * no other run writes into. GenesisTools.app refuses to remember, or to auto-allow, a vault-key request from a bun
 * process whose working folder changed after it started, because a self-deleting bunfig.toml preload looks exactly
 * like that (`untrustedBunfigPreloads` in VaultUnlock.swift). The home folder changes every few seconds, so in it 24
 * of 1771 usage polls (2026-11-16..17) put up a Touch ID window. The empty folder removes only that one reason: the
 * app still asks when bun starts without the launcher's `--config=` flag, or when the caller fails its other checks.
 * `GENESIS_TOOLS_DAEMON_DIR` moves this folder with the run logs (`resolveBaseDir`).
 */
export function taskWorkingDir(): string {
    return join(resolveBaseDir(), "task-cwd");
}

export async function ensureStorage(): Promise<void> {
    await getStorage().ensureDirs();
    mkdirSync(getLogsBaseDir(), { recursive: true });
}

/** The tasks a hand-edited config may hold: a valid name (the rule registerTask enforces) and a parsable interval. */
export function validateTasks(tasks: DaemonTask[]): DaemonTask[] {
    return tasks.filter((task) => {
        if (!isValidTaskName(task.name)) {
            logger.warn({ task: task.name }, '[daemon] invalid task name in config (empty, or with "/", "\\" or "..")');
            return false;
        }

        try {
            parseInterval(task.every);
            return true;
        } catch (err) {
            logger.warn({ err, task: task.name, every: task.every }, "[daemon] invalid task interval in config");
            return false;
        }
    });
}

export async function loadConfig(): Promise<DaemonConfig> {
    const config = await getStorage().getConfig<DaemonConfig>();

    if (!config || !Array.isArray(config.tasks)) {
        return { tasks: [] };
    }

    return { ...config, tasks: validateTasks(config.tasks) };
}

export async function getTask(name: string): Promise<DaemonTask | undefined> {
    const config = await loadConfig();
    return config.tasks.find((t) => t.name === name);
}

export async function upsertTask(task: DaemonTask): Promise<void> {
    await getStorage().atomicConfigUpdate<DaemonConfig>((config) => {
        if (!Array.isArray(config.tasks)) {
            config.tasks = [];
        }

        const idx = config.tasks.findIndex((t) => t.name === task.name);

        if (idx >= 0) {
            config.tasks[idx] = task;
        } else {
            config.tasks.push(task);
        }
    });
}

export async function removeTask(name: string): Promise<boolean> {
    let removed = false;

    await getStorage().atomicConfigUpdate<DaemonConfig>((config) => {
        if (!Array.isArray(config.tasks)) {
            config.tasks = [];
            return;
        }

        const before = config.tasks.length;
        config.tasks = config.tasks.filter((t) => t.name !== name);
        removed = config.tasks.length !== before;
    });

    return removed;
}

export async function setTaskEnabled(name: string, enabled: boolean): Promise<void> {
    await getStorage().atomicConfigUpdate<DaemonConfig>((config) => {
        const task = config.tasks?.find((t) => t.name === name);

        if (!task) {
            throw new Error(`Task "${name}" not found`);
        }

        task.enabled = enabled;
    });
}

/** The task config file (`~/.genesis-tools/daemon/config.json`). */
export function getConfigPath(): string {
    return getStorage().getConfigPath();
}

/** The fields `tools daemon config set` (and the Daemon pane through it) may change. `null` clears a field back to
 *  its default. */
export interface TaskPatch {
    every?: string;
    timeoutMs?: number | null;
    retries?: number;
    enabled?: boolean;
    notify?: boolean | "failure";
    priority?: TaskPriority | null;
    missedRun?: MissedRunPolicy | null;
    /**
     * Writes the rule of the task's gate `daemon.<name>` in the power rules: N holds scheduled runs while the battery
     * is under N percent; null sets the rule to the `off` preset (runs on any power, whatever the tooling default).
     */
    minBatteryPercent?: number | null;
    description?: string;
    /** The shell command the task runs; replaces the old one whole. */
    command?: string;
}

/** Every reason the patch cannot be applied, as sentences; empty when it can. */
export function validateTaskPatch(patch: TaskPatch): string[] {
    const errors: string[] = [];

    if (patch.every !== undefined) {
        try {
            parseInterval(patch.every);
        } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
        }
    }

    if (patch.timeoutMs !== undefined && patch.timeoutMs !== null) {
        if (!Number.isInteger(patch.timeoutMs) || patch.timeoutMs < 1_000) {
            errors.push(`timeoutMs must be a whole number of milliseconds, at least 1000; got ${patch.timeoutMs}`);
        }
    }

    if (patch.retries !== undefined && (!Number.isInteger(patch.retries) || patch.retries < 0 || patch.retries > 10)) {
        errors.push(`retries must be a whole number from 0 to 10; got ${patch.retries}`);
    }

    if (patch.priority !== undefined && patch.priority !== null && !TASK_PRIORITIES.includes(patch.priority)) {
        errors.push(`priority must be one of ${TASK_PRIORITIES.join(", ")}; got ${patch.priority}`);
    }

    const minBattery = patch.minBatteryPercent;
    if (minBattery !== undefined && minBattery !== null) {
        if (!Number.isInteger(minBattery) || minBattery < 1 || minBattery > 100) {
            errors.push(`minBatteryPercent must be a whole number from 1 to 100; got ${minBattery}`);
        }
    }

    if (patch.command !== undefined && patch.command.trim() === "") {
        errors.push("command must not be empty");
    }

    const missed = patch.missedRun;
    if (missed !== undefined && missed !== null) {
        if (!MISSED_RUN_MODES.includes(missed.mode)) {
            errors.push(`missedRun.mode must be one of ${MISSED_RUN_MODES.join(", ")}; got ${missed.mode}`);
        }

        if (missed.mode === "retry-at") {
            const times = missed.times ?? [];
            if (times.length === 0) {
                errors.push("retry-at needs at least one time, such as 10:00,12:00");
            }

            for (const time of times) {
                if (timeOnDay(time, new Date()) === null) {
                    errors.push(`retry-at time must be HH:MM (24 h); got "${time}"`);
                }
            }
        }
    }

    return errors;
}

function applyPatch(task: DaemonTask, patch: TaskPatch): void {
    if (patch.every !== undefined) {
        task.every = patch.every;
    }

    if (patch.timeoutMs !== undefined) {
        if (patch.timeoutMs === null) {
            delete task.timeoutMs;
        } else {
            task.timeoutMs = patch.timeoutMs;
        }
    }

    if (patch.retries !== undefined) {
        task.retries = patch.retries;
    }

    if (patch.enabled !== undefined) {
        task.enabled = patch.enabled;
    }

    if (patch.notify !== undefined) {
        task.notify = patch.notify;
    }

    if (patch.priority !== undefined) {
        // An explicit "normal" is stored, so a tool that registers the task again with a low default keeps it.
        if (patch.priority === null) {
            delete task.priority;
        } else {
            task.priority = patch.priority;
        }
    }

    if (patch.missedRun !== undefined) {
        if (patch.missedRun === null || patch.missedRun.mode === "asap") {
            delete task.missedRun;
        } else {
            task.missedRun =
                patch.missedRun.mode === "retry-at"
                    ? { mode: "retry-at", times: (patch.missedRun.times ?? []).map((t) => t.trim()) }
                    : { mode: patch.missedRun.mode };
        }
    }

    if (patch.minBatteryPercent !== undefined && hasLegacyPower(task)) {
        // The rule now lives in the power rules (`updateTask` wrote it); a legacy minimum would only confuse a reader.
        Reflect.deleteProperty(task, "power");
    }

    if (patch.description !== undefined) {
        task.description = patch.description;
    }

    if (patch.command !== undefined) {
        task.command = patch.command;
    }
}

/**
 * Changes one task's fields in one atomic config update, after validating them. The running daemon re-reads the
 * config every tick, so a change takes effect on its next tick without a restart. Throws on an unknown task or an
 * invalid field, and then writes nothing.
 */
export async function updateTask(
    name: string,
    patch: TaskPatch,
    options: { store?: PowerStore } = {}
): Promise<DaemonTask> {
    const errors = validateTaskPatch(patch);
    if (errors.length > 0) {
        throw new Error(errors.join("; "));
    }

    if (patch.minBatteryPercent !== undefined) {
        const key = daemonGateKey(name);
        if (!(await getTask(name))) {
            throw new Error(`Task "${name}" not found`);
        }

        const rule: GateRule =
            patch.minBatteryPercent === null ? { preset: "off" } : batteryMinimumRule(patch.minBatteryPercent);
        await (options.store ?? createPowerStore()).apply([{ op: "set-gate", key, rule }], "daemon config set");
        logger.info({ task: name, gate: key, rule }, "[daemon] task power rule set");
    }

    let updated: DaemonTask | undefined;
    await getStorage().atomicConfigUpdate<DaemonConfig>((config) => {
        const task = config.tasks?.find((t) => t.name === name);

        if (!task) {
            throw new Error(`Task "${name}" not found`);
        }

        applyPatch(task, patch);
        updated = { ...task };
    });

    if (!updated) {
        throw new Error(`Task "${name}" not found`);
    }

    logger.info({ task: name, patch }, "[daemon] task updated");
    return updated;
}

/** A run held back by the power rules is tried again after this long. */
export const POWER_RECHECK_MS = 15 * 60_000;
/** A run held only because somebody uses the Mac starts anyway after this long, so a daily job never misses a day. */
export const IN_USE_HOLD_LIMIT_MS = 20 * 3_600_000;

/** The power gate of a daemon task. */
export function daemonGateId(taskName: string): GateId {
    return `daemon.${taskName}`;
}

/**
 * The task's gate as a rule key. Refused for a gate that is never held (`daemon.power-sample`), and for a task name
 * that makes the key a pattern (`*`, `group.*`): a rule there would hold every task the pattern covers.
 */
export function checkDaemonGateKey(taskName: string): GateKeyCheck {
    const gate = daemonGateId(taskName);
    const check = checkGateKey(gate);
    if (check.ok && check.pattern) {
        return {
            ok: false,
            message: `"${gate}" would be a pattern over other tasks; give the task a name without "*"`,
        };
    }

    return check;
}

/** The task's gate as a key the rules may hold; throws where `checkDaemonGateKey` refuses it. */
function daemonGateKey(taskName: string): GateKey {
    const check = checkDaemonGateKey(taskName);
    if (!check.ok) {
        throw new Error(`Task "${taskName}" takes no power rule: ${check.message}`);
    }

    return check.key;
}

/** The rule a battery minimum of N stands for: hold while the battery is under N percent (on AC power too). */
export function batteryMinimumRule(percent: number): GateRule {
    return { holdWhen: [{ batteryBelow: percent }] };
}

/** A task as stored before the power rules: `power.minBatteryPercent`, a field `DaemonTask` no longer has. */
interface LegacyPowerFields {
    power: { minBatteryPercent?: unknown };
}

/** True while a stored task still carries the legacy `power` field that `migrateDaemonPower` moves. */
export function hasLegacyPower<T extends object>(task: T): task is T & LegacyPowerFields {
    return "power" in task && typeof task.power === "object" && task.power !== null;
}

function legacyMinimum(task: LegacyPowerFields): number | undefined {
    const min = task.power.minBatteryPercent;
    return typeof min === "number" ? min : undefined;
}

export interface LegacyPowerEntry {
    task: string;
    /** Undefined: the field holds no minimum, and the migration only removes it. */
    min: number | undefined;
    /** The rule of the task's gate the minimum stands for; null without a minimum, or for a gate never held. */
    seed: { key: GateKey; rule: GateRule } | null;
    /** Why a minimum has no seed: its gate is never held, so the minimum never had an effect. */
    dropped?: string;
}

/** Every task that still carries the legacy field, with the rule its battery minimum stands for. */
export function legacyPowerEntries(tasks: readonly DaemonTask[]): LegacyPowerEntry[] {
    const entries: LegacyPowerEntry[] = [];
    for (const task of tasks) {
        if (!hasLegacyPower(task)) {
            continue;
        }

        const min = legacyMinimum(task);
        if (min === undefined) {
            entries.push({ task: task.name, min, seed: null });
            continue;
        }

        const check = checkDaemonGateKey(task.name);
        entries.push(
            check.ok
                ? { task: task.name, min, seed: { key: check.key, rule: batteryMinimumRule(min) } }
                : { task: task.name, min, seed: null, dropped: check.message }
        );
    }

    return entries;
}

/**
 * The power rules with each unmigrated battery minimum in place, as `migrateDaemonPower` will seed it: a gate entry
 * the user set wins. Readers use it until the migration has run (it runs at the daemon start).
 */
export function withLegacyMinimums(policy: PowerPolicy, tasks: readonly DaemonTask[]): PowerPolicy {
    const seeds = legacyPowerEntries(tasks).flatMap((entry) => (entry.seed ? [entry.seed] : []));
    return seeds.length === 0 ? policy : withSeededGates(policy, seeds);
}

export interface DaemonPowerMigration {
    /** Tasks whose battery minimum was offered to the rules (`seed-gates` keeps a rule the gate already has). */
    seeded: string[];
    /** Tasks whose legacy `power` field was removed from the daemon config. */
    removed: string[];
}

/**
 * Moves every task's legacy `power.minBatteryPercent` into the power rules as the rule of `daemon.<name>`, then
 * removes `task.power`. Two writes in two files: one `seed-gates` op (it never overwrites a rule the user set),
 * then one `atomicConfigUpdate` that removes only a field still equal to what was seeded. A crash between them
 * repeats harmlessly on the next run, and a run with nothing to move writes nothing. The daemon start and
 * `tools daemon config set` call it; a diagnostic (`status`, the `config list` listing) never does.
 */
export async function migrateDaemonPower(options: { store?: PowerStore } = {}): Promise<DaemonPowerMigration> {
    const config = await loadConfig();
    const entries = legacyPowerEntries(config.tasks);
    if (entries.length === 0) {
        return { seeded: [], removed: [] };
    }

    for (const entry of entries) {
        if (entry.dropped !== undefined) {
            // Such a gate is never held, so the minimum already had no effect; it is dropped with the field.
            logger.warn(
                { task: entry.task, min: entry.min, reason: entry.dropped },
                "[daemon] battery minimum dropped"
            );
        }
    }

    const rules = entries.flatMap((entry) => (entry.seed ? [entry.seed] : []));
    const seeded = entries.filter((entry) => entry.seed !== null).map((entry) => entry.task);
    const moved = new Map(entries.map((entry) => [entry.task, entry.min]));

    if (rules.length > 0) {
        await (options.store ?? createPowerStore()).apply([{ op: "seed-gates", rules }], "daemon migration");
    }

    const removed: string[] = [];
    await getStorage().atomicConfigUpdate<DaemonConfig>((raw) => {
        for (const task of Array.isArray(raw.tasks) ? raw.tasks : []) {
            if (hasLegacyPower(task) && moved.has(task.name) && legacyMinimum(task) === moved.get(task.name)) {
                Reflect.deleteProperty(task, "power");
                removed.push(task.name);
            }
        }
    });
    logger.info({ seeded, removed }, "[daemon] task battery minimums moved into the power rules");
    return { seeded, removed };
}
