import { conditionSignals, evaluateCondition } from "./conditions";
import { presetDef } from "./policy";
import type { PowerSignalName } from "./signals";
import type { PowerSnapshot } from "./snapshot";
import type { GateRule, PowerCondition, PowerPolicy } from "./types";

/** The conditions of a rule: its own, or those of the preset it names. Null: no such preset. */
export function ruleConditions(policy: Pick<PowerPolicy, "presets">, rule: GateRule): PowerCondition[] | null {
    return "holdWhen" in rule ? rule.holdWhen : (presetDef(policy, rule.preset)?.holdWhen ?? null);
}

/** The signals that the conditions read, each once. */
export function signalsOf(conditions: readonly PowerCondition[]): PowerSignalName[] {
    return [...new Set(conditions.flatMap(conditionSignals))];
}

export type ConditionsMatch =
    | { matched: PowerCondition; reasons: string[] }
    /** `unknown`: the conditions that could not be answered, each with its reasons. */
    | { matched: null; unknown: { condition: PowerCondition; reasons: string[] }[] };

/** The first condition that holds. What an unanswered one means is the caller's choice: a gate runs, the pool is careful. */
export function firstMatch(conditions: readonly PowerCondition[], snapshot: PowerSnapshot): ConditionsMatch {
    const unknown: { condition: PowerCondition; reasons: string[] }[] = [];
    for (const condition of conditions) {
        const result = evaluateCondition(condition, snapshot);
        if (result.match) {
            return { matched: condition, reasons: result.reasons };
        }

        if (result.unknown.length > 0) {
            unknown.push({ condition, reasons: result.unknown });
        }
    }

    return { matched: null, unknown };
}
