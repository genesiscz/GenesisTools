import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { env } from "@genesiscz/utils/env";
import { macosBatteryRulesCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { logger } from "@genesiscz/utils/logger";
import {
    type PowerSignalName,
    type PowerSignalReads,
    type PowerSnapshot,
    readPowerSignals,
} from "@genesiscz/utils/macos/power";
import type { Dims } from "@genesiscz/utils/metrics";
import { metrics } from "@genesiscz/utils/metrics";
import { type GateId, gateInfo, type RunnableGateId } from "./catalog";
import { conditionText, signalValue } from "./conditions";
import { decide, describeHold, neededSignals } from "./decide";
import { describeEvent, type PowerEvent } from "./events";
import { createPowerStore, type PowerStore } from "./store";
import type { GateCaller, GateOverrides, GateVerdict, HeldVerdict, PowerInputs } from "./types";

const { log, out } = logger.scoped("power");

/** The metrics project of every power record. */
export const POWER_METRICS_PROJECT = "GenesisTools";
/** EX_TEMPFAIL: a refused check did not run; never 0, so it cannot read as a pass. */
export const HELD_EXIT_CODE = 75;

export type CheckOutcome = { kind: "pass" } | { kind: "fail"; exitCode: number } | { kind: "timeout" };
export type CheckRunOutcome = CheckOutcome["kind"] | "held";

export type GatedResult =
    | { ran: true; verdict: GateVerdict; outcome: CheckOutcome; durationMs: number }
    | { ran: false; verdict: HeldVerdict };

/** Seams for tests and for a caller that already holds a store or a reading. */
export interface GateRuntime {
    store?: PowerStore;
    readSignals?: (names: PowerSignalName[]) => Promise<PowerSnapshot>;
    now?: () => number;
    overrides?: GateOverrides;
}

let defaultStore: PowerStore | null = null;

function storeOf(runtime: GateRuntime): PowerStore {
    if (runtime.store) {
        return runtime.store;
    }

    defaultStore ??= createPowerStore();
    return defaultStore;
}

/** `GT_POWER=off`, `CI` and an outer gate's `GT_POWER_DECIDED`, read through `env.power`. */
export function readOverrides(): GateOverrides {
    return { force: env.power.isForcedOff(), ci: env.power.isCi(), outer: env.power.getOuterDecision() };
}

let warnedProblems = false;

function warnProblemsOnce(inputs: PowerInputs): void {
    if (warnedProblems || inputs.problems.length === 0) {
        return;
    }

    warnedProblems = true;
    log.warn({ problems: inputs.problems, fileOnly: true }, `power: ${inputs.problems.length} config entries ignored`);
    out.printlnErr(
        `warning: power: ${inputs.problems.length} power rule entries were ignored (${inputs.problems
            .map((problem) => `${problem.path}: ${problem.message}`)
            .join("; ")}). ${macosBatteryRulesCommand()} shows them.`
    );
}

/** An empty reading: no signal was needed. */
export function emptySnapshot(at: number): PowerSnapshot {
    return { at, signals: {} };
}

/** A reading where every named signal failed with one reason (a read that timed out or threw as a whole). */
export function failedSnapshot(input: { names: Iterable<PowerSignalName>; at: number; reason: string }): PowerSnapshot {
    const signals: PowerSignalReads = {};
    for (const name of input.names) {
        signals[name] = { ok: false, reason: input.reason };
    }

    return { at: input.at, signals };
}

/** The reason when the reading holds signals and none of them was read; null when one was, or none was asked. */
export function wholeReadFailure(snapshot: PowerSnapshot): string | null {
    const reads = Object.values(snapshot.signals).filter((read) => read !== undefined);
    if (reads.length === 0 || reads.some((read) => read.ok)) {
        return null;
    }

    const failed = reads.find((read) => !read.ok);
    return failed && !failed.ok ? failed.reason : null;
}

/**
 * Decides one gate. Reads the rules (sync) and only the power signals the gate's rule needs; reports nothing.
 * `enforceGate` and `runGated` add the sentence, the log line and the metrics.
 */
export async function evaluateGate(input: { gate: GateId; runtime?: GateRuntime }): Promise<GateVerdict> {
    const runtime = input.runtime ?? {};
    const now = (runtime.now ?? Date.now)();
    const inputs = storeOf(runtime).read();
    warnProblemsOnce(inputs);
    const plan = {
        gate: input.gate,
        inputs,
        overrides: runtime.overrides ?? readOverrides(),
        now,
    };
    const names = [...neededSignals(plan)];
    const snapshot = names.length === 0 ? emptySnapshot(now) : await (runtime.readSignals ?? readPowerSignals)(names);
    const verdict = decide({ ...plan, snapshot });
    log.debug(
        { gate: input.gate, run: verdict.run, why: verdict.run ? verdict.why.kind : "hold", signals: names },
        "power: gate decided"
    );
    if (verdict.run && verdict.why.kind === "power-unknown") {
        log.warn(
            { gate: input.gate, reasons: verdict.why.reasons },
            "power: could not read the power state; gates run"
        );
    }

    return verdict;
}

/** Decide; on a hold say it (stderr, day log, `gate.held`). Reads power at most once, only when a rule needs it. */
export async function enforceGate(
    gate: RunnableGateId,
    caller: GateCaller,
    runtime: GateRuntime = {}
): Promise<GateVerdict> {
    const verdict = await evaluateGate({ gate, runtime });
    if (!verdict.run) {
        reportHold(verdict, caller);
    }

    return verdict;
}

/**
 * `enforceGate`, then `work(childEnv)` with GT_POWER_DECIDED set, so nested gates do not ask again. Records
 * `check.run` unless an outer gate decided (that door records it).
 */
export async function runGated(
    input: {
        gate: RunnableGateId;
        caller: GateCaller;
        work: (childEnv: Record<string, string>) => Promise<CheckOutcome>;
    },
    runtime: GateRuntime = {}
): Promise<GatedResult> {
    const now = (runtime.now ?? Date.now)();
    const verdict = await evaluateGate({ gate: input.gate, runtime });
    const trigger = gateInfo(input.gate)?.family ?? "run";
    if (!verdict.run) {
        reportHold(verdict, input.caller);
        recordCheckRun({
            gate: input.gate,
            outcome: "held",
            durationMs: 0,
            trigger,
            snapshot: verdict.hold.snapshot,
            caller: input.caller,
        });
        return { ran: false, verdict };
    }

    // source and percent on every check.run: the battery read runs beside the work and is used only when it is in by
    // the time the work ends, so it never adds wall time; a slower read records the run without a reading.
    const recorded = verdict.why.kind !== "outer";
    const latest: { snapshot: PowerSnapshot | null } = { snapshot: null };
    if (recorded) {
        (runtime.readSignals ?? readPowerSignals)(["battery"]).then(
            (snapshot) => {
                latest.snapshot = snapshot;
            },
            (err: unknown) => {
                log.debug({ err, gate: input.gate }, "power: the battery read for check.run failed");
            }
        );
    }

    const record = (outcome: CheckRunOutcome, durationMs: number, exitCode?: number): void => {
        if (!recorded) {
            return;
        }

        recordCheckRun({
            gate: input.gate,
            outcome,
            durationMs,
            trigger,
            snapshot: latest.snapshot,
            caller: input.caller,
            exitCode,
        });
    };
    const started = Date.now();
    let outcome: CheckOutcome;
    try {
        outcome = await input.work(decisionEnv(verdict, now));
    } catch (err) {
        // A work that throws is a failed attempt in check.run; the caller still gets the original error.
        record("fail", Date.now() - started);
        throw err;
    }

    const durationMs = Date.now() - started;
    record(outcome.kind, durationMs, outcome.kind === "fail" ? outcome.exitCode : undefined);
    return { ran: true, verdict, outcome, durationMs };
}

/** pass 0, fail its code, timeout 124; held: 0 for a skip, 75 for a refuse or a defer. */
export function exitCodeOf(result: GatedResult): number {
    if (!result.ran) {
        return result.verdict.hold.action === "skip" ? 0 : HELD_EXIT_CODE;
    }

    if (result.outcome.kind === "pass") {
        return 0;
    }

    if (result.outcome.kind === "timeout") {
        return 124;
    }

    return result.outcome.exitCode;
}

/** `{ GT_POWER_DECIDED: "<gate>@<ms>" }` for the children of a decided gate; an outer decision passes on unchanged. */
export function decisionEnv(verdict: GateVerdict, now: number): Record<string, string> {
    const key = env.power.getDecidedEnvKey();
    if (verdict.run && verdict.why.kind === "outer") {
        return { [key]: `${verdict.why.gate}@${verdict.why.at}` };
    }

    return { [key]: `${verdict.gate}@${now}` };
}

function snapshotDims(snapshot: PowerSnapshot | null): { source: string | null; percent: number | null } {
    const battery = snapshot ? signalValue(snapshot, "battery") : null;
    return { source: battery?.source ?? null, percent: battery?.battery?.percent ?? null };
}

/**
 * Says a hold once: the sentence on stderr, the day log with the fields, metric `gate.held`. A refused direct check
 * also prints a FOR AGENTS block: it did not run and must not be reported as passed.
 */
export function reportHold(verdict: HeldVerdict, caller: GateCaller): void {
    const hold = verdict.hold;
    const sentence = describeHold(verdict, caller);
    const { source, percent } = snapshotDims(hold.snapshot);
    const origin = hold.rule.origin.kind === "gate" ? hold.rule.origin.key : hold.rule.origin.kind;
    const matched = conditionText(hold.matched);
    out.printlnErr(sentence);
    log.warn(
        {
            fileOnly: true,
            gate: verdict.gate,
            domain: hold.domain,
            action: hold.action,
            preset: hold.rule.preset,
            origin,
            source,
            batteryPercent: percent,
            matched,
            where: caller.where,
            command: caller.command,
        },
        sentence
    );
    const dims: Dims = {
        gate: verdict.gate,
        family: hold.family,
        domain: hold.domain,
        action: hold.action,
        preset: hold.rule.preset ?? "inline",
        origin,
        source,
        percent,
    };
    metrics.record(POWER_METRICS_PROJECT, "gate.held", 1, dims, {
        where: caller.where,
        command: caller.command,
        matched,
    });
    if (hold.action === "refuse") {
        outputAgentInstructions({
            severity: "warning",
            stop: true,
            text: [
                `${verdict.gate} did not run: the power rules held it (${hold.reasons.join(" and ")}).`,
                "Do not report this check as passed. It did not run.",
                `GT_POWER=off runs it anyway; use that only when the user asked for the run on this power.`,
            ].join("\n"),
        });
    }
}

/** Metric `check.run` (ms; 0 when held) for one check, by the door that decided it. */
export function recordCheckRun(input: {
    gate: GateId;
    outcome: CheckRunOutcome;
    durationMs: number;
    /** pre-commit, pre-push, run, job. */
    trigger: string;
    snapshot: PowerSnapshot | null;
    caller?: GateCaller;
    exitCode?: number;
}): void {
    const { source, percent } = snapshotDims(input.snapshot);
    const dims: Dims = {
        gate: input.gate,
        check: gateInfo(input.gate)?.check ?? input.gate,
        trigger: input.trigger,
        outcome: input.outcome,
        source,
        percent,
    };
    metrics.record(POWER_METRICS_PROJECT, "check.run", input.durationMs, dims, {
        where: input.caller?.where,
        command: input.caller?.command,
        exitCode: input.exitCode,
    });
}

/** Metric `hook.run` (ms) for one hook run: its outcome and how many stages the rules held. */
export function recordHookRun(input: { hook: string; outcome: string; held: number; durationMs: number }): void {
    metrics.record(POWER_METRICS_PROJECT, "hook.run", input.durationMs, {
        hook: input.hook,
        outcome: input.outcome,
        held: input.held,
    });
}

/** `power.battery_percent`, `power.wall_w`, `power.system_w`, `power.battery_w`; a null value records nothing. */
export function recordPowerSample(snapshot: PowerSnapshot, sampler: "monitor" | "daemon" | "sample"): number {
    const battery = signalValue(snapshot, "battery");
    if (!battery) {
        return 0;
    }

    const dims: Dims = { source: battery.source, state: battery.battery?.state ?? null, sampler };
    const values: Array<[string, number | null]> = [
        ["power.battery_percent", battery.battery?.percent ?? null],
        ["power.wall_w", battery.flow.wallWatts],
        ["power.system_w", battery.flow.systemWatts],
        ["power.battery_w", battery.flow.batteryWatts],
    ];
    let recorded = 0;
    for (const [metric, value] of values) {
        if (value === null) {
            continue;
        }

        metrics.record(POWER_METRICS_PROJECT, metric, value, dims);
        recorded++;
    }

    return recorded;
}

/** Metric `power.event` (1; dims kind, from, to) for one transition. */
export function recordPowerEvent(event: PowerEvent): void {
    metrics.record(
        POWER_METRICS_PROJECT,
        "power.event",
        1,
        { kind: event.kind, from: event.from, to: event.to },
        { detail: event.detail, sentence: describeEvent(event) }
    );
}
