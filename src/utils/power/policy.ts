import { createHash } from "node:crypto";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { BUILTIN_PRESETS, checkGateKey, type GateKey, isBuiltinPreset } from "./catalog";
import {
    CONDITION_KEYS,
    CONDITIONS,
    type ConditionInput,
    splitConditionText,
    unescapeConditionItem,
} from "./conditions";
import {
    DOMAINS,
    type Domain,
    type DomainPolicy,
    type GateRule,
    isDomain,
    type Pause,
    type PauseScope,
    type PauseState,
    type PolicyProblem,
    type PowerCondition,
    type PowerPolicy,
    type PresetDef,
} from "./types";

/** One condition: at least one key, no unknown key. Built from the `CONDITIONS` rows. */
export const powerConditionSchema = z
    .strictObject({
        on: CONDITIONS.on.schema.optional(),
        batteryBelow: CONDITIONS.batteryBelow.schema.optional(),
        adapterWattsBelow: CONDITIONS.adapterWattsBelow.schema.optional(),
        draining: CONDITIONS.draining.schema.optional(),
        lidClosed: CONDITIONS.lidClosed.schema.optional(),
        keepAwake: CONDITIONS.keepAwake.schema.optional(),
        keepAwakeBy: CONDITIONS.keepAwakeBy.schema.optional(),
        lowPowerMode: CONDITIONS.lowPowerMode.schema.optional(),
        thermalNotNominal: CONDITIONS.thermalNotNominal.schema.optional(),
        systemWattsAbove: CONDITIONS.systemWattsAbove.schema.optional(),
        wallWattsBelow: CONDITIONS.wallWattsBelow.schema.optional(),
        inUse: CONDITIONS.inUse.schema.optional(),
    })
    .refine((condition) => Object.values(condition).some((value) => value !== undefined), {
        message: "a condition needs at least one key",
    }) satisfies z.ZodType<PowerCondition>;

export const holdWhenSchema = z.array(powerConditionSchema).min(1, "holdWhen needs at least one condition");

export const presetDefSchema = z.strictObject({
    description: z.string().optional(),
    holdWhen: holdWhenSchema,
}) satisfies z.ZodType<PresetDef>;

/** Words the CLI and the editors offer beside the preset names (`rules set <gate> inherit`, the task editor's keep). */
export const RESERVED_PRESET_NAMES: readonly string[] = ["inherit", "keep"];

export const presetNameSchema = z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "a preset name is letters, digits, - and _");

export const gateRuleSchema = z.union([
    z.strictObject({ preset: z.string().min(1) }),
    z.strictObject({ holdWhen: holdWhenSchema }),
]) satisfies z.ZodType<GateRule>;

export const domainSchema = z.enum(DOMAINS);

/** The whole `power` key as JSON Schema source for the editor; `parsePolicy` reads it entry by entry instead. */
export const powerPolicySchema = z.strictObject({
    presets: z.record(z.string(), presetDefSchema).optional(),
    dev: z
        .strictObject({ preset: z.string().optional(), gates: z.record(z.string(), gateRuleSchema).optional() })
        .optional(),
    tooling: z
        .strictObject({ preset: z.string().optional(), gates: z.record(z.string(), gateRuleSchema).optional() })
        .optional(),
});

export function emptyPolicy(): PowerPolicy {
    return { presets: {}, dev: { gates: {} }, tooling: { gates: {} } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function zodMessage(error: z.ZodError): string {
    return error.issues
        .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
        .join("; ");
}

/** A preset name a rule may reference: a built-in, or a user preset that parsed. */
export function presetExists(policy: Pick<PowerPolicy, "presets">, name: string): boolean {
    return isBuiltinPreset(name) || Object.hasOwn(policy.presets, name);
}

/**
 * Reads the raw `power` key. Every bad entry is dropped on its own with a `PolicyProblem`, so one typo never
 * switches the whole policy off; a gate whose entry was dropped falls back to its domain.
 */
export function parsePolicy(raw: unknown): { policy: PowerPolicy; problems: PolicyProblem[] } {
    const policy = emptyPolicy();
    const problems: PolicyProblem[] = [];
    if (raw === undefined || raw === null) {
        return { policy, problems };
    }

    if (!isRecord(raw)) {
        problems.push({ path: "power", message: "power must be an object" });
        return { policy, problems };
    }

    for (const key of Object.keys(raw)) {
        if (key !== "presets" && !isDomain(key)) {
            problems.push({ path: `power.${key}`, message: `unknown key (expected presets, ${DOMAINS.join(", ")})` });
        }
    }

    readPresets({ raw: raw.presets, policy, problems });
    for (const domain of DOMAINS) {
        policy[domain] = readDomain({ raw: raw[domain], domain, policy, problems });
    }

    return { policy, problems };
}

function readPresets(input: { raw: unknown; policy: PowerPolicy; problems: PolicyProblem[] }): void {
    if (input.raw === undefined) {
        return;
    }

    if (!isRecord(input.raw)) {
        input.problems.push({ path: "power.presets", message: "presets must be an object" });
        return;
    }

    for (const [name, value] of Object.entries(input.raw)) {
        const path = `power.presets.${name}`;
        if (isBuiltinPreset(name)) {
            input.problems.push({ path, message: `"${name}" is a built-in preset and cannot be redefined` });
            continue;
        }

        if (RESERVED_PRESET_NAMES.includes(name)) {
            input.problems.push({
                path,
                message: `"${name}" is reserved: the rule editors offer it beside the presets`,
            });
            continue;
        }

        const nameCheck = presetNameSchema.safeParse(name);
        if (!nameCheck.success) {
            input.problems.push({ path, message: zodMessage(nameCheck.error) });
            continue;
        }

        const parsed = presetDefSchema.safeParse(value);
        if (!parsed.success) {
            input.problems.push({ path, message: zodMessage(parsed.error) });
            continue;
        }

        input.policy.presets[name] = parsed.data;
    }
}

function readDomain(input: {
    raw: unknown;
    domain: Domain;
    policy: PowerPolicy;
    problems: PolicyProblem[];
}): DomainPolicy {
    const result: DomainPolicy = { gates: {} };
    const path = `power.${input.domain}`;
    if (input.raw === undefined) {
        return result;
    }

    if (!isRecord(input.raw)) {
        input.problems.push({ path, message: `${input.domain} must be an object` });
        return result;
    }

    for (const key of Object.keys(input.raw)) {
        if (key !== "preset" && key !== "gates") {
            input.problems.push({ path: `${path}.${key}`, message: "unknown key (expected preset, gates)" });
        }
    }

    const preset = input.raw.preset;
    if (preset !== undefined) {
        if (typeof preset !== "string" || !presetExists(input.policy, preset)) {
            input.problems.push({ path: `${path}.preset`, message: `no preset named ${SafeJSON.stringify(preset)}` });
        } else {
            result.preset = preset;
        }
    }

    const gates = input.raw.gates;
    if (gates === undefined) {
        return result;
    }

    if (!isRecord(gates)) {
        input.problems.push({ path: `${path}.gates`, message: "gates must be an object" });
        return result;
    }

    for (const [key, value] of Object.entries(gates)) {
        const problem = gateEntryProblem({ key, value, domain: input.domain, policy: input.policy });
        if (problem !== null) {
            input.problems.push({ path: `${path}.gates.${key}`, message: problem });
            continue;
        }

        const parsed = gateRuleSchema.parse(value);
        result.gates[key] = parsed;
    }

    return result;
}

/** Why a gate entry cannot stand under this domain, or null when it can. */
export function gateEntryProblem(input: {
    key: string;
    value: unknown;
    domain: Domain;
    policy: Pick<PowerPolicy, "presets">;
}): string | null {
    const check = checkGateKey(input.key);
    if (!check.ok) {
        return check.message;
    }

    if (check.domain !== input.domain) {
        return `the ${check.family} family belongs to ${check.domain}, not ${input.domain}`;
    }

    const parsed = gateRuleSchema.safeParse(input.value);
    if (!parsed.success) {
        return `expected { "preset": "<name>" } or { "holdWhen": [...] }: ${zodMessage(parsed.error)}`;
    }

    if ("preset" in parsed.data && !presetExists(input.policy, parsed.data.preset)) {
        return `no preset named "${parsed.data.preset}"`;
    }

    return null;
}

/** The domain a gate key's family fixes; null for a key that is not a gate key. */
export function domainOfKey(key: string): Domain | null {
    const check = checkGateKey(key);
    return check.ok ? check.domain : null;
}

/**
 * The policy with each rule as its gate's entry where the gate has none: what the `seed-gates` op writes, in memory.
 * The daemon reads a task's unmigrated battery minimum this way until `migrateDaemonPower` has moved it.
 */
export function withSeededGates(
    policy: PowerPolicy,
    rules: ReadonlyArray<{ key: GateKey; rule: GateRule }>
): PowerPolicy {
    const next = structuredClone(policy);
    for (const { key, rule } of rules) {
        const domain = domainOfKey(key);
        if (domain !== null && !Object.hasOwn(next[domain].gates, key)) {
            next[domain].gates[key] = rule;
        }
    }

    return next;
}

/** Every entry of both domains, keyed as in the config. */
export function gateEntries(policy: PowerPolicy): Array<{ key: GateKey; domain: Domain; rule: GateRule }> {
    const entries: Array<{ key: GateKey; domain: Domain; rule: GateRule }> = [];
    for (const domain of DOMAINS) {
        for (const [key, rule] of Object.entries(policy[domain].gates)) {
            const check = checkGateKey(key);
            if (check.ok) {
                entries.push({ key: check.key, domain, rule });
            }
        }
    }

    return entries;
}

/** A copy of a preset definition, its conditions included: editing the copy never changes a built-in preset. */
export function copyPresetDef(def: {
    readonly description?: string;
    readonly holdWhen: readonly PowerCondition[];
}): PresetDef {
    return {
        ...(def.description !== undefined ? { description: def.description } : {}),
        holdWhen: def.holdWhen.map((condition) => structuredClone(condition)),
    };
}

/** The preset definition by name, built-ins included (as a copy); null for an unknown name. */
export function presetDef(policy: Pick<PowerPolicy, "presets">, name: string): PresetDef | null {
    if (isBuiltinPreset(name)) {
        return copyPresetDef(BUILTIN_PRESETS[name]);
    }

    return Object.hasOwn(policy.presets, name) ? policy.presets[name] : null;
}

/**
 * `on=battery,below=90` (the CLI form) as a condition; flags stand alone (`draining`), lists use `|`, and a
 * backslash escapes a `,` or `|` inside a list item (`conditionText` writes it that way).
 */
export function parseConditionText(
    text: string
): { ok: true; condition: PowerCondition } | { ok: false; message: string } {
    const raw: Record<string, unknown> = {};
    for (const part of splitConditionText(text, ",")
        .map((piece) => piece.trim())
        .filter((piece) => piece.length > 0)) {
        const eq = part.indexOf("=");
        const token = eq === -1 ? part : part.slice(0, eq);
        const key = CONDITION_KEYS.find((candidate) => CONDITIONS[candidate].token === token || candidate === token);
        if (!key) {
            return {
                ok: false,
                message: `unknown condition "${token}" (${CONDITION_KEYS.map((k) => CONDITIONS[k].token).join(", ")})`,
            };
        }

        const input = CONDITIONS[key].input;
        const value = conditionValue({ token, input, value: eq === -1 ? undefined : part.slice(eq + 1) });
        if (!value.ok) {
            return value;
        }

        raw[key] = value.value;
    }

    const parsed = powerConditionSchema.safeParse(raw);
    if (!parsed.success) {
        return { ok: false, message: zodMessage(parsed.error) };
    }

    return { ok: true, condition: parsed.data };
}

const TRUE_WORDS = new Set(["true", "1", "yes"]);
const FALSE_WORDS = new Set(["false", "0", "no"]);

/** One `token=value` as the condition's value; an empty number or a word that is not true or false is refused. */
function conditionValue(input: {
    token: string;
    input: ConditionInput;
    value: string | undefined;
}): { ok: true; value: unknown } | { ok: false; message: string } {
    if (input.value === undefined) {
        return { ok: true, value: true };
    }

    if (input.input.kind === "number") {
        const text = input.value.trim();
        const number = Number(text);
        if (text.length === 0 || !Number.isFinite(number)) {
            return { ok: false, message: `${input.token}= needs a number, not "${input.value}"` };
        }

        return { ok: true, value: number };
    }

    if (input.input.kind === "boolean" || input.input.kind === "flag") {
        const word = input.value.trim().toLowerCase();
        if (TRUE_WORDS.has(word) || FALSE_WORDS.has(word)) {
            return { ok: true, value: TRUE_WORDS.has(word) };
        }

        return { ok: false, message: `${input.token}= is true or false, not "${input.value}"` };
    }

    if (input.input.kind === "names") {
        return {
            ok: true,
            value: splitConditionText(input.value, "|")
                .map(unescapeConditionItem)
                .filter((name) => name.length > 0),
        };
    }

    return { ok: true, value: input.value };
}

// ─── Pauses (power-state.json) ──────────────────────────────────────────────

export const PAUSE_SCOPES = ["all", ...DOMAINS] as const satisfies readonly PauseScope[];

const pauseSchema = z.strictObject({
    at: z.number(),
    until: z.number().nullable(),
    by: z.string(),
    reason: z.string().optional(),
}) satisfies z.ZodType<Pause>;

/** Reads power-state.json; a bad pause entry is dropped with a problem. */
export function parsePauses(raw: unknown): { pauses: PauseState; problems: PolicyProblem[] } {
    const pauses: PauseState = { pauses: {} };
    const problems: PolicyProblem[] = [];
    if (raw === undefined || raw === null) {
        return { pauses, problems };
    }

    const entries = isRecord(raw) ? raw.pauses : undefined;
    if (!isRecord(entries)) {
        if (!isRecord(raw) || raw.pauses !== undefined) {
            problems.push({ path: "power-state.pauses", message: "pauses must be an object" });
        }

        return { pauses, problems };
    }

    for (const scope of PAUSE_SCOPES) {
        const value = entries[scope];
        if (value === undefined) {
            continue;
        }

        const parsed = pauseSchema.safeParse(value);
        if (!parsed.success) {
            problems.push({ path: `power-state.pauses.${scope}`, message: zodMessage(parsed.error) });
            continue;
        }

        pauses.pauses[scope] = parsed.data;
    }

    return { pauses, problems };
}

/** The pauses still running at `now`. */
export function livePauses(state: PauseState, now: number): PauseState {
    const live: PauseState = { pauses: {} };
    for (const scope of PAUSE_SCOPES) {
        const pause = state.pauses[scope];
        if (pause && (pause.until === null || pause.until > now)) {
            live.pauses[scope] = pause;
        }
    }

    return live;
}

// ─── Revision ───────────────────────────────────────────────────────────────

function canonical(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(canonical);
    }

    if (isRecord(value)) {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((key) => [key, canonical(value[key])])
        );
    }

    return value ?? null;
}

/** A short hash of the canonical JSON of the raw `power` fragment: the same rules always give the same revision. */
export function policyRevision(raw: unknown): string {
    return createHash("sha256")
        .update(SafeJSON.stringify(canonical(raw)) ?? "null")
        .digest("hex")
        .slice(0, 12);
}
