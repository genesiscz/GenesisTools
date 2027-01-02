import { z } from "zod";
import { adapterWattsBelow } from "./conditions/adapter-watts-below";
import { batteryBelow } from "./conditions/battery-below";
import { draining } from "./conditions/draining";
import { inUse } from "./conditions/in-use";
import { keepAwake } from "./conditions/keep-awake";
import { keepAwakeBy } from "./conditions/keep-awake-by";
import { lidClosed } from "./conditions/lid-closed";
import { loadPerCore } from "./conditions/load-per-core";
import { lowPowerMode } from "./conditions/low-power-mode";
import { on } from "./conditions/on";
import { systemWattsAbove } from "./conditions/system-watts-above";
import { thermalNotNominal } from "./conditions/thermal-not-nominal";
import { wallWattsBelow } from "./conditions/wall-watts-below";
import { definePowerConditions, type PowerRuler } from "./define";
import type { PowerSignalName } from "./signals";
import type { PowerSnapshot } from "./snapshot";

/** Every condition a rule can name. A new one is a file in `conditions/` and a row here; the key is also its key in the config. */
export const CONDITIONS = definePowerConditions({
    on,
    batteryBelow,
    adapterWattsBelow,
    draining,
    lidClosed,
    keepAwake,
    keepAwakeBy,
    lowPowerMode,
    thermalNotNominal,
    systemWattsAbove,
    wallWattsBelow,
    inUse,
    loadPerCore,
});

type Conditions = typeof CONDITIONS;
type LimitOf<R> = R extends PowerRuler<string, infer V, infer _Signal> ? V : never;
type ConditionValues = { [K in ConditionKey]: LimitOf<Conditions[K]> };

export type ConditionKey = keyof Conditions;
/** The keys of one condition AND together; a preset's `holdWhen` ORs its conditions. */
export type PowerCondition = { [K in ConditionKey]?: ConditionValues[K] };

/** The same table, in the form that a loop over the keys can use. */
const rulers: { readonly [K in ConditionKey]: PowerRuler<K, ConditionValues[K]> } = CONDITIONS;

export function isConditionKey(key: string): key is ConditionKey {
    return Object.hasOwn(CONDITIONS, key);
}

export const CONDITION_KEYS: ConditionKey[] = Object.keys(CONDITIONS).filter(isConditionKey);

type ConditionShape = { [K in ConditionKey]: z.ZodOptional<z.ZodType<ConditionValues[K]>> };

const shape: ConditionShape = Object.assign(
    {},
    ...CONDITION_KEYS.map((key) => ({ [key]: CONDITIONS[key].schema.optional() }))
);

/** One condition of a rule: at least one key, no unknown key. */
export const powerConditionSchema = z
    .strictObject(shape)
    .refine((condition) => Object.values(condition).some((value) => value !== undefined), {
        message: "a condition needs at least one key",
    }) satisfies z.ZodType<PowerCondition>;

/** The rule in words, whatever the Mac says now: "the Mac is on battery and the battery is under 90%". */
export function describeCondition(condition: PowerCondition): string {
    return conditionKeys(condition)
        .map((key) => {
            const value = condition[key];
            return value === undefined ? "" : ruleWords(rulers[key], value);
        })
        .join(" and ");
}

function ruleWords<V>(ruler: PowerRuler<string, V>, value: V): string {
    return ruler.rule(value);
}

/** The keys a condition sets. */
export function conditionKeys(condition: PowerCondition): ConditionKey[] {
    return CONDITION_KEYS.filter((key) => condition[key] !== undefined);
}

/** The signals a condition reads. */
export function conditionSignals(condition: PowerCondition): PowerSignalName[] {
    return [...new Set(conditionKeys(condition).map((key) => CONDITIONS[key].signal))];
}

/** A list item in the CLI form: a backslash escapes `\`, `,` and `|`, so a name holding them reads back as one name. */
export function escapeConditionItem(item: string): string {
    return item.replace(/[\\,|]/g, (char) => `\\${char}`);
}

/** An escaped list item as the name it stands for. */
export function unescapeConditionItem(item: string): string {
    return item.replace(/\\(.)/gs, "$1");
}

/** Splits the CLI form at each `separator` no backslash escapes; the pieces keep their escapes. */
export function splitConditionText(text: string, separator: "," | "|"): string[] {
    const pieces: string[] = [];
    let current = "";
    for (let at = 0; at < text.length; at++) {
        const char = text[at];
        if (char === "\\" && at + 1 < text.length) {
            current += char + text[at + 1];
            at++;
            continue;
        }

        if (char === separator) {
            pieces.push(current);
            current = "";
            continue;
        }

        current += char;
    }

    pieces.push(current);
    return pieces;
}

/** `{ on: "battery", batteryBelow: 90 }` as `on=battery,below=90`: the CLI form of a condition. */
export function conditionText(condition: PowerCondition): string {
    return conditionKeys(condition)
        .map((key) => {
            const value = condition[key];
            const token = CONDITIONS[key].token;
            if (value === true) {
                return token;
            }

            return `${token}=${Array.isArray(value) ? value.map(escapeConditionItem).join("|") : String(value)}`;
        })
        .join(",");
}

export type ConditionEval = { match: true; reasons: string[] } | { match: false; unknown: string[] };

/** Every key true: a match with one phrase per key. A key whose signal is missing or failed never matches. */
export function evaluateCondition(condition: PowerCondition, snapshot: PowerSnapshot): ConditionEval {
    const reasons: string[] = [];
    const unknown: string[] = [];
    let match = true;
    for (const key of conditionKeys(condition)) {
        const result = evaluateKey({ key, condition, snapshot });
        if (result === null) {
            unknown.push(failureOf(CONDITIONS[key].signal, snapshot));
            match = false;
            continue;
        }

        if (!result.match) {
            match = false;
            continue;
        }

        reasons.push(result.reason);
    }

    if (match && reasons.length > 0) {
        return { match: true, reasons };
    }

    return { match: false, unknown };
}

function evaluateKey(input: {
    key: ConditionKey;
    condition: PowerCondition;
    snapshot: PowerSnapshot;
}): { match: boolean; reason: string } | null {
    const value = input.condition[input.key];
    if (value === undefined) {
        return { match: true, reason: "" };
    }

    return runRuler({ ruler: rulers[input.key], value, snapshot: input.snapshot });
}

function runRuler<V>(input: {
    ruler: PowerRuler<string, V>;
    value: V;
    snapshot: PowerSnapshot;
}): { match: boolean; reason: string } | null {
    const result = input.ruler.test(input.value, input.snapshot);
    if (result === null) {
        return null;
    }

    return { match: result, reason: result ? input.ruler.describe(input.value, input.snapshot) : "" };
}

function failureOf(signal: PowerSignalName, snapshot: PowerSnapshot): string {
    const read = snapshot.signals[signal];
    if (!read) {
        return `the ${signal} signal was not read`;
    }

    if (!read.ok) {
        return `the ${signal} signal failed: ${read.reason}`;
    }

    return `the ${signal} signal has no value for this condition`;
}
