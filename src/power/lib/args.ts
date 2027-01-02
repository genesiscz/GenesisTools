import { parseDuration } from "@genesiscz/utils/format";
import { checkGateKey, type GateInfo, isDomain, type PowerCondition, parseConditionText } from "@genesiscz/utils/power";
import type { PolicyOpInput } from "@genesiscz/utils/power/api";
import { workByName } from "./work";

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

/** The value words of `rules set`: a preset name, `off` (never holds) or `inherit` (drop the entry). */
export const RULE_VALUE_HINT = "<preset|off|inherit>";

/**
 * `rules set <target> <value>` as one op. The target is `dev`, `tooling`, a gate id or a `<prefix>.*` pattern;
 * `inherit` removes the entry, any other word names a preset (`off` is the built-in one that never holds).
 */
export function ruleSetOp(target: string, value: string): Parsed<PolicyOpInput> {
    const word = value.trim();
    if (word.length === 0) {
        return { ok: false, message: `a rule value is ${RULE_VALUE_HINT}` };
    }

    if (isDomain(target)) {
        if (word === "inherit") {
            return { ok: true, value: { op: "clear-domain", domain: target } };
        }

        return { ok: true, value: { op: "set-domain", domain: target, preset: word } };
    }

    const check = checkGateKey(target);
    if (!check.ok) {
        return { ok: false, message: check.message };
    }

    if (word === "inherit") {
        return { ok: true, value: { op: "clear-gate", key: check.key } };
    }

    return { ok: true, value: { op: "set-gate", key: check.key, rule: { preset: word } } };
}

/** `rules set` for a target that can also be a name: one op for each gate that has it. */
export function ruleSetOps(input: {
    target: string;
    value: string;
    gates: ReadonlyArray<{ info: GateInfo }>;
}): Parsed<PolicyOpInput[]> {
    const exact = ruleSetOp(input.target, input.value);
    const named = exact.ok ? [] : workByName(input.gates, input.target);
    const parsed = named.length === 0 ? [exact] : named.map(({ info }) => ruleSetOp(info.id, input.value));
    const ops: PolicyOpInput[] = [];
    for (const op of parsed) {
        if (!op.ok) {
            return op;
        }

        ops.push(op.value);
    }

    return { ok: true, value: ops };
}

/** `--when on=battery,below=90 --when below=30`: each flag is one AND-group, the groups are OR-ed. */
export function parseWhenList(when: readonly string[]): Parsed<PowerCondition[]> {
    if (when.length === 0) {
        return { ok: false, message: "a preset needs at least one --when <conditions>" };
    }

    const conditions: PowerCondition[] = [];
    for (const text of when) {
        const parsed = parseConditionText(text);
        if (!parsed.ok) {
            return { ok: false, message: `--when ${text}: ${parsed.message}` };
        }

        conditions.push(parsed.condition);
    }

    return { ok: true, value: conditions };
}

/** `rules preset <name> …` as one op: `--remove [--replace-with <p>]`, or `--when … [--description …]`. */
export function presetOp(input: {
    name: string;
    when: readonly string[];
    description?: string;
    remove?: boolean;
    replaceWith?: string;
}): Parsed<PolicyOpInput> {
    if (input.remove) {
        if (input.when.length > 0) {
            return { ok: false, message: "--remove takes no --when" };
        }

        return {
            ok: true,
            value: {
                op: "remove-preset",
                name: input.name,
                ...(input.replaceWith ? { replaceWith: input.replaceWith } : {}),
            },
        };
    }

    if (input.replaceWith) {
        return { ok: false, message: "--replace-with goes with --remove" };
    }

    const holdWhen = parseWhenList(input.when);
    if (!holdWhen.ok) {
        return holdWhen;
    }

    return {
        ok: true,
        value: {
            op: "put-preset",
            name: input.name,
            preset: {
                ...(input.description ? { description: input.description } : {}),
                holdWhen: holdWhen.value,
            },
        },
    };
}

/** A duration flag (`5s`, `2h`, `1h30m`; a bare number is minutes); refused under `minMs`. */
export function parseDurationFlag(input: { flag: string; text: string; minMs: number }): Parsed<number> {
    const ms = parseDuration(input.text);
    if (ms <= 0) {
        return { ok: false, message: `${input.flag} "${input.text}" is not a duration (5s, 10m, 2h, 1h30m)` };
    }

    if (ms < input.minMs) {
        return { ok: false, message: `${input.flag} must be at least ${input.minMs / 1000}s` };
    }

    return { ok: true, value: ms };
}
