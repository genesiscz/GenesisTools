import type { PowerSignalName, PowerSnapshot } from "@genesiscz/utils/macos/power";
import { type GateId, gateInfo, patternCovers } from "./catalog";
import { conditionSignals, evaluateCondition } from "./conditions";
import { presetDef } from "./policy";
import type {
    GateCaller,
    GateOverrides,
    GateVerdict,
    HeldVerdict,
    PauseScope,
    PowerInputs,
    PowerPolicy,
    ResolvedRule,
    RuleOrigin,
} from "./types";

/** A leaked GT_POWER_DECIDED in a long-lived child stops counting after this. */
export const OUTER_DECISION_TTL_MS = 3 * 3_600_000;

export interface LegacyPower {
    /** A daemon task's `power.minBatteryPercent`, until the migration moved it into the rules. */
    minBatteryPercent?: number;
}

export interface DecideInput {
    gate: GateId;
    legacy?: LegacyPower;
    inputs: PowerInputs;
    snapshot: PowerSnapshot;
    overrides: GateOverrides;
    now: number;
}

export type PlanInput = Omit<DecideInput, "snapshot">;

/**
 * The rule that applies to a gate: its exact entry, else the longest `<prefix>.*` entry, else a legacy daemon
 * minimum, else its domain's preset. Null: no rule, the gate runs.
 */
export function resolveRule(input: { policy: PowerPolicy; gate: GateId; legacy?: LegacyPower }): ResolvedRule | null {
    const info = gateInfo(input.gate);
    if (!info) {
        return null;
    }

    const gates = input.policy[info.domain].gates;
    let key: string | null = Object.hasOwn(gates, input.gate) ? input.gate : null;
    if (key === null) {
        const patterns = Object.keys(gates)
            .filter((candidate) => patternCovers(candidate, input.gate))
            .sort((a, b) => b.length - a.length);
        key = patterns[0] ?? null;
    }

    if (key !== null) {
        const rule = gates[key];
        const origin: RuleOrigin = { kind: "gate", key, domain: info.domain };
        if ("holdWhen" in rule) {
            return { preset: null, holdWhen: rule.holdWhen, origin };
        }

        return fromPreset({ policy: input.policy, name: rule.preset, origin });
    }

    const min = input.legacy?.minBatteryPercent;
    if (min !== undefined) {
        return { preset: null, holdWhen: [{ batteryBelow: min }], origin: { kind: "legacy", minBatteryPercent: min } };
    }

    const domainPreset = input.policy[info.domain].preset;
    if (domainPreset !== undefined) {
        return fromPreset({
            policy: input.policy,
            name: domainPreset,
            origin: { kind: "domain", domain: info.domain },
        });
    }

    return null;
}

function fromPreset(input: { policy: PowerPolicy; name: string; origin: RuleOrigin }): ResolvedRule | null {
    const def = presetDef(input.policy, input.name);
    if (!def) {
        return null;
    }

    return { preset: input.name, holdWhen: def.holdWhen, origin: input.origin };
}

type PreRule =
    | { done: true; verdict: GateVerdict }
    | { done: false; rule: ResolvedRule; info: NonNullable<ReturnType<typeof gateInfo>> };

/** Every step of `decide` before the power reading. */
function beforeReading(input: PlanInput): PreRule {
    const gate = input.gate;
    const info = gateInfo(gate);
    if (!info) {
        return { done: true, verdict: { gate, run: true, why: { kind: "unknown-gate" } } };
    }

    if (info.ungated !== null) {
        return { done: true, verdict: { gate, run: true, why: { kind: "ungated", reason: info.ungated } } };
    }

    const outer = input.overrides.outer;
    if (outer !== null && input.now - outer.at >= 0 && input.now - outer.at < OUTER_DECISION_TTL_MS) {
        return { done: true, verdict: { gate, run: true, why: { kind: "outer", gate: outer.gate, at: outer.at } } };
    }

    if (input.overrides.force) {
        return { done: true, verdict: { gate, run: true, why: { kind: "forced" } } };
    }

    if (input.overrides.ci) {
        return { done: true, verdict: { gate, run: true, why: { kind: "ci" } } };
    }

    const scopes: PauseScope[] = ["all", info.domain];
    for (const scope of scopes) {
        const pause = input.inputs.pauses.pauses[scope];
        if (pause && (pause.until === null || pause.until > input.now)) {
            return { done: true, verdict: { gate, run: true, why: { kind: "paused", scope, until: pause.until } } };
        }
    }

    const rule = resolveRule({ policy: input.inputs.policy, gate, legacy: input.legacy });
    if (rule === null) {
        return { done: true, verdict: { gate, run: true, why: { kind: "no-rule" } } };
    }

    if (rule.holdWhen.length === 0) {
        return { done: true, verdict: { gate, run: true, why: { kind: "off", rule } } };
    }

    return { done: false, rule, info };
}

/** The signals `decide` would read for this gate; empty when it decides without a reading. */
export function neededSignals(input: PlanInput): Set<PowerSignalName> {
    const pre = beforeReading(input);
    if (pre.done) {
        return new Set();
    }

    return new Set(pre.rule.holdWhen.flatMap(conditionSignals));
}

/** True only when `decide` would look at the reading. */
export function needsPower(input: PlanInput): boolean {
    return neededSignals(input).size > 0;
}

/** Pure: the verdict of one gate from the rules, the pauses, one reading and the env overrides. */
export function decide(input: DecideInput): GateVerdict {
    const pre = beforeReading(input);
    if (pre.done) {
        return pre.verdict;
    }

    const unknown: string[] = [];
    for (const condition of pre.rule.holdWhen) {
        const result = evaluateCondition(condition, input.snapshot);
        if (result.match) {
            return {
                gate: input.gate,
                run: false,
                hold: {
                    action: pre.info.action,
                    domain: pre.info.domain,
                    family: pre.info.family,
                    rule: pre.rule,
                    matched: condition,
                    reasons: result.reasons,
                    snapshot: input.snapshot,
                },
            };
        }

        unknown.push(...result.unknown);
    }

    if (unknown.length > 0) {
        return {
            gate: input.gate,
            run: true,
            why: { kind: "power-unknown", rule: pre.rule, reasons: [...new Set(unknown)] },
        };
    }

    return { gate: input.gate, run: true, why: { kind: "clear", rule: pre.rule } };
}

/** "the rule for pre-push.*", "the dev default", "the task's battery minimum". */
export function describeOrigin(origin: RuleOrigin): string {
    if (origin.kind === "gate") {
        return `the rule for ${origin.key}`;
    }

    if (origin.kind === "legacy") {
        return `the task's battery minimum of ${origin.minBatteryPercent}%`;
    }

    return `the ${origin.domain} default`;
}

function clock(at: number): string {
    const date = new Date(at);
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * The one hold sentence: `warning: <gate> at <where> did not run "<command>" because <reason> (preset "<p>",
 * <origin>). <how to force>`.
 */
export function describeHold(verdict: HeldVerdict, caller: GateCaller): string {
    const hold = verdict.hold;
    const verb = hold.action === "defer" ? "did not start" : "did not run";
    const reason = hold.reasons.join(" and ");
    const preset = hold.rule.preset === null ? "its own conditions" : `preset "${hold.rule.preset}"`;
    const head = `warning: ${verdict.gate} at ${caller.where} ${verb} "${caller.command}" because ${reason} (${preset}, ${describeOrigin(hold.rule.origin)}).`;
    if (hold.action === "defer") {
        const when = caller.retryAt === undefined ? "later" : `at ${clock(caller.retryAt)}`;
        return `${head} The daemon tries again ${when}.`;
    }

    return `${head} ${caller.rerun ?? `GT_POWER=off ${caller.command}`} runs it anyway.`;
}

/** "runs: no rule", "held: preset …": one short line per verdict for `check` and the editor. */
export function describeVerdict(verdict: GateVerdict): string {
    if (!verdict.run) {
        return `held (${verdict.hold.action}): ${verdict.hold.reasons.join(" and ")}`;
    }

    const why = verdict.why;
    switch (why.kind) {
        case "ungated":
            return `runs: never held (${why.reason})`;
        case "unknown-gate":
            return "runs: not a known gate";
        case "outer":
            return `runs: ${why.gate} already decided for this work`;
        case "forced":
            return "runs: GT_POWER=off";
        case "ci":
            return "runs: CI";
        case "paused":
            return why.until === null
                ? `runs: rules paused (${why.scope}) until resumed`
                : `runs: rules paused (${why.scope}) until ${clock(why.until)}`;
        case "no-rule":
            return "runs: no rule";
        case "off":
            return `runs: ${describeOrigin(why.rule.origin)} is off`;
        case "power-unknown":
            return `runs: power unknown (${why.reasons.join("; ")})`;
        case "clear":
            return `runs: no condition of ${describeRule(why.rule)} holds`;
    }
}

function describeRule(rule: ResolvedRule): string {
    return rule.preset === null ? describeOrigin(rule.origin) : `preset "${rule.preset}"`;
}
