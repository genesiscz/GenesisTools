import { defineApi, defineMethod, jsonSchemaOf } from "@genesiscz/utils/api-descriptor";
import type { JsonSchema } from "@genesiscz/utils/api-descriptor/render";
import {
    type BatterySignal,
    POWER_SIGNAL_NAMES,
    type PowerSignalName,
    type PowerSignalReads,
    type PowerSnapshot,
} from "@genesiscz/utils/macos/power";
import { z } from "zod";
import { BUILTIN_PRESETS, checkGateKey, type GateInfo, listGates } from "./catalog";
import { NOBODY_THERE } from "./conditions";
import { decide, describeVerdict, resolveRule } from "./decide";
import { failedSnapshot, readOverrides } from "./gate";
import {
    copyPresetDef,
    domainSchema,
    gateRuleSchema,
    PAUSE_SCOPES,
    powerPolicySchema,
    presetDefSchema,
} from "./policy";
import type { PolicyOp, PowerStore } from "./store";
import type {
    GateOverrides,
    GateVerdict,
    PauseState,
    PolicyProblem,
    PowerInputs,
    PowerPolicy,
    PresetDef,
    ResolvedRule,
} from "./types";

// ─── Assumed power (check --assume battery,40) ──────────────────────────────

export const assumeSchema = z.strictObject({
    source: z.enum(["ac", "battery", "ups"]).optional(),
    percent: z.number().min(0).max(100).optional(),
    lidClosed: z.boolean().optional(),
    lowPowerMode: z.boolean().optional(),
    keepAwakeBy: z.array(z.string().min(1)).optional(),
    adapterWatts: z.number().min(0).optional(),
    wallWatts: z.number().min(0).optional(),
    systemWatts: z.number().min(0).optional(),
    hot: z.boolean().optional(),
    /** Somebody works at the Mac now, or nobody does. */
    inUse: z.boolean().optional(),
});

export type PowerAssume = z.infer<typeof assumeSchema>;

/** `battery,40`, `ac`, `battery,15,lid-closed,low-power,keep-awake=Amphetamine,adapter=30`: the CLI form. */
export function parseAssume(text: string): { ok: true; assume: PowerAssume } | { ok: false; message: string } {
    const assume: PowerAssume = {};
    for (const part of text
        .split(",")
        .map((piece) => piece.trim())
        .filter((piece) => piece.length > 0)) {
        const equals = part.indexOf("=");
        const name = equals === -1 ? part : part.slice(0, equals);
        const value = equals === -1 ? undefined : part.slice(equals + 1);
        const bare = value === undefined;
        if (bare && (name === "ac" || name === "battery" || name === "ups")) {
            assume.source = name;
        } else if (/^\d+%?$/.test(part)) {
            assume.percent = Number(part.replace("%", ""));
        } else if (bare && name === "lid-closed") {
            assume.lidClosed = true;
        } else if (bare && name === "lid-open") {
            assume.lidClosed = false;
        } else if (bare && name === "low-power") {
            assume.lowPowerMode = true;
        } else if (bare && name === "hot") {
            assume.hot = true;
        } else if (bare && (name === "in-use" || name === "away")) {
            assume.inUse = name === "in-use";
        } else if (name === "keep-awake" && value) {
            assume.keepAwakeBy = value.split("|").filter((app) => app.length > 0);
        } else if (
            (name === "adapter" || name === "wall" || name === "system") &&
            value &&
            /^\d+(\.\d+)?$/.test(value)
        ) {
            const key = name === "adapter" ? "adapterWatts" : name === "wall" ? "wallWatts" : "systemWatts";
            assume[key] = Number(value);
        } else {
            return {
                ok: false,
                message: `unknown assumption "${part}" (ac, battery, <percent>, lid-closed, lid-open, low-power, hot, in-use, away, keep-awake=<app|app>, adapter=<W>, wall=<W>, system=<W>)`,
            };
        }
    }

    const parsed = assumeSchema.safeParse(assume);
    if (!parsed.success) {
        return { ok: false, message: parsed.error.issues.map((issue) => issue.message).join("; ") };
    }

    return { ok: true, assume: parsed.data };
}

function assumedBattery(base: BatterySignal | null, assume: PowerAssume): BatterySignal {
    const source = assume.source ?? base?.source ?? "ac";
    const percent = assume.percent ?? base?.battery?.percent ?? null;
    const onBattery = source === "battery";
    // A real reading on the other source says nothing about this one: its wall, battery watts and state are unknown.
    const sameSource = base?.source === source;
    const acState = sameSource ? (base?.battery?.state ?? "not-charging") : percent === 100 ? "charged" : "charging";
    return {
        source,
        battery:
            percent === null
                ? null
                : {
                      percent,
                      state: onBattery ? "discharging" : acState,
                      minutesToEmpty: base?.battery?.minutesToEmpty ?? null,
                      minutesToFull: base?.battery?.minutesToFull ?? null,
                      cycleCount: base?.battery?.cycleCount ?? null,
                  },
        adapter: onBattery
            ? null
            : {
                  ratedWatts: assume.adapterWatts ?? base?.adapter?.ratedWatts ?? null,
                  name: base?.adapter?.name ?? null,
              },
        flow: {
            wallWatts: assume.wallWatts ?? (onBattery ? 0 : sameSource ? (base?.flow.wallWatts ?? null) : null),
            systemWatts: assume.systemWatts ?? base?.flow.systemWatts ?? null,
            batteryWatts: onBattery
                ? Math.max(sameSource ? (base?.flow.batteryWatts ?? 0) : 0, 1)
                : sameSource
                  ? (base?.flow.batteryWatts ?? null)
                  : null,
        },
        reader: base?.reader ?? "ioreg",
    };
}

/** A real reading with the assumed values laid over it; an assumed signal never fails. */
export function assumeSnapshot(input: { base: PowerSnapshot | null; assume: PowerAssume; now: number }): PowerSnapshot {
    const base = input.base?.signals ?? {};
    const signals: PowerSignalReads = { ...base };
    const a = input.assume;
    const batteryBase = base.battery?.ok ? base.battery.value : null;
    const touchesBattery = [a.source, a.percent, a.adapterWatts, a.wallWatts, a.systemWatts].some(
        (v) => v !== undefined
    );
    if (touchesBattery) {
        signals.battery = { ok: true, value: assumedBattery(batteryBase, a) };
    }

    if (a.lidClosed !== undefined) {
        signals.lid = { ok: true, value: { lidClosed: a.lidClosed } };
    }

    if (a.lowPowerMode !== undefined) {
        signals.powerMode = { ok: true, value: { mode: a.lowPowerMode ? "low" : "automatic" } };
    }

    if (a.keepAwakeBy !== undefined) {
        const owners = a.keepAwakeBy.map((name, index) => ({
            pid: index + 1,
            name,
            assertion: "PreventUserIdleSystemSleep",
            label: null,
            system: false,
        }));
        signals.keepAwake = { ok: true, value: { active: owners.length > 0, by: [...a.keepAwakeBy], owners } };
    }

    if (a.hot !== undefined) {
        signals.thermal = {
            ok: true,
            value: a.hot
                ? { level: "assumed", cpuSpeedLimit: null, nominal: false }
                : { level: "nominal", cpuSpeedLimit: null, nominal: true },
        };
    }

    if (a.inUse !== undefined) {
        signals.presence = { ok: true, value: a.inUse ? { idleSeconds: 0, locked: false } : NOBODY_THERE };
    }

    return { at: input.now, signals };
}

// ─── The view (pure) ────────────────────────────────────────────────────────

export interface PowerPresetView {
    name: string;
    def: PresetDef;
    builtin: boolean;
    /** Every place that names it: "dev", "tooling", or a gate key. */
    usedBy: string[];
}

export interface PowerGateView {
    info: GateInfo;
    rule: ResolvedRule | null;
    verdict: GateVerdict;
    /** "held (skip): the Mac is on battery", "runs: no rule". */
    summary: string;
}

export interface PowerView {
    at: number;
    read: PowerSnapshot;
    assumed: boolean;
    revision: string;
    policy: PowerPolicy;
    problems: readonly PolicyProblem[];
    pauses: PauseState;
    overrides: GateOverrides;
    /** JSON Schema of the `power` key, for an editor. */
    schema: JsonSchema;
    presets: PowerPresetView[];
    gates: PowerGateView[];
}

function presetUsers(policy: PowerPolicy, name: string): string[] {
    const users: string[] = [];
    for (const domain of ["dev", "tooling"] as const) {
        if (policy[domain].preset === name) {
            users.push(domain);
        }

        for (const [key, rule] of Object.entries(policy[domain].gates)) {
            if ("preset" in rule && rule.preset === name) {
                users.push(key);
            }
        }
    }

    return users;
}

/** Pure: every preset with its users and every gate with its rule and verdict under one reading. */
export function buildPowerView(input: {
    inputs: PowerInputs;
    snapshot: PowerSnapshot;
    gates: readonly GateInfo[];
    overrides: GateOverrides;
    now: number;
    assumed?: boolean;
}): PowerView {
    const policy = input.inputs.policy;
    const builtins: PowerPresetView[] = Object.entries(BUILTIN_PRESETS).map(([name, def]) => ({
        name,
        def: copyPresetDef(def),
        builtin: true,
        usedBy: presetUsers(policy, name),
    }));
    const users: PowerPresetView[] = Object.entries(policy.presets).map(([name, def]) => ({
        name,
        def,
        builtin: false,
        usedBy: presetUsers(policy, name),
    }));
    const gates = input.gates.map((info): PowerGateView => {
        const verdict = decide({
            gate: info.id,
            inputs: input.inputs,
            snapshot: input.snapshot,
            overrides: input.overrides,
            now: input.now,
        });
        return { info, rule: resolveRule({ policy, gate: info.id }), verdict, summary: describeVerdict(verdict) };
    });

    return {
        at: input.now,
        read: input.snapshot,
        assumed: input.assumed ?? false,
        revision: input.inputs.revision,
        policy,
        problems: input.inputs.problems,
        pauses: input.inputs.pauses,
        overrides: input.overrides,
        schema: jsonSchemaOf(powerPolicySchema),
        presets: [...builtins, ...users],
        gates,
    };
}

// ─── The method table (CLI today, hub socket later) ─────────────────────────

const gateKeyParam = z.string().min(1).describe("a gate id (pre-push.typecheck) or a pattern (pre-push.guard.*)");

export const policyOpInputSchema = z.discriminatedUnion("op", [
    z.strictObject({ op: z.literal("set-gate"), key: gateKeyParam, rule: gateRuleSchema }),
    z.strictObject({ op: z.literal("clear-gate"), key: gateKeyParam }),
    z.strictObject({ op: z.literal("set-domain"), domain: domainSchema, preset: z.string().min(1) }),
    z.strictObject({ op: z.literal("clear-domain"), domain: domainSchema }),
    z.strictObject({ op: z.literal("put-preset"), name: z.string().min(1), preset: presetDefSchema }),
    z.strictObject({
        op: z.literal("remove-preset"),
        name: z.string().min(1),
        replaceWith: z.string().min(1).optional(),
    }),
    z.strictObject({
        op: z.literal("seed-gates"),
        rules: z.array(z.strictObject({ key: gateKeyParam, rule: gateRuleSchema })).min(1),
    }),
]);

export type PolicyOpInput = z.infer<typeof policyOpInputSchema>;

/** A wire op as a typed `PolicyOp`: the gate keys are checked here, so the store gets `GateKey`s. */
export function toPolicyOp(input: PolicyOpInput): PolicyOp {
    const key = (raw: string) => {
        const check = checkGateKey(raw);
        if (!check.ok) {
            throw new Error(`${input.op}: ${check.message}`);
        }

        return check.key;
    };

    switch (input.op) {
        case "set-gate":
            return { op: "set-gate", key: key(input.key), rule: input.rule };
        case "clear-gate":
            return { op: "clear-gate", key: key(input.key) };
        case "seed-gates":
            return { op: "seed-gates", rules: input.rules.map((rule) => ({ key: key(rule.key), rule: rule.rule })) };
        default:
            return input;
    }
}

const powerViewSchema = z.custom<PowerView>((value) => typeof value === "object" && value !== null);
const pauseScopeSchema = z.enum(PAUSE_SCOPES);

export const powerApi = defineApi({
    id: "power",
    global: "power",
    title: "Power rules",
    summary: "Read the Mac's power, and read or change the rules that hold work back on battery.",
    methods: [
        defineMethod({
            name: "view",
            doc: "Reads every power signal and shows each gate's rule and verdict; assume lays values over the reading.",
            effect: "read",
            params: z.strictObject({ assume: assumeSchema.optional() }),
            result: powerViewSchema,
            resultName: "PowerView",
        }),
        defineMethod({
            name: "apply",
            doc: "Changes the rules; expectedRevision refuses the write when the rules changed since they were read.",
            effect: "reversible",
            params: z.strictObject({
                ops: z.array(policyOpInputSchema).min(1),
                by: z.string().min(1),
                expectedRevision: z.string().optional(),
            }),
            result: powerViewSchema,
            resultName: "PowerView",
        }),
        defineMethod({
            name: "pause",
            doc: "Pauses the rules (every gate runs) for a scope, for forMs or until resumed.",
            effect: "reversible",
            params: z.strictObject({
                scope: pauseScopeSchema,
                forMs: z.number().int().positive().nullable(),
                by: z.string().min(1),
                reason: z.string().optional(),
            }),
            result: powerViewSchema,
            resultName: "PowerView",
        }),
        defineMethod({
            name: "resume",
            doc: "Ends the pause of a scope, or of every scope.",
            effect: "reversible",
            params: z.strictObject({ scope: z.union([pauseScopeSchema, z.literal("every")]), by: z.string().min(1) }),
            result: powerViewSchema,
            resultName: "PowerView",
        }),
    ],
});

/** What the hub pushes later: the rules or pauses changed, or a new reading. */
export const POWER_EVENTS = ["power.changed", "power.read"] as const;

export interface PowerMethods {
    view(params: { assume?: PowerAssume }): Promise<PowerView>;
    apply(params: { ops: PolicyOpInput[]; by: string; expectedRevision?: string }): Promise<PowerView>;
    pause(params: {
        scope: (typeof PAUSE_SCOPES)[number];
        forMs: number | null;
        by: string;
        reason?: string;
    }): Promise<PowerView>;
    resume(params: { scope: (typeof PAUSE_SCOPES)[number] | "every"; by: string }): Promise<PowerView>;
}

export function createPowerMethods(deps: {
    store: PowerStore;
    readSignals: (names: PowerSignalName[]) => Promise<PowerSnapshot>;
    daemonTasks: () => readonly string[];
    now: () => number;
    overrides?: () => GateOverrides;
}): PowerMethods {
    const build = (input: { read: PowerSnapshot; now: number; assume?: PowerAssume }): PowerView => {
        const { read, now, assume } = input;
        const snapshot = assume ? assumeSnapshot({ base: read, assume, now }) : read;
        // The view shows what the rules decide, so an outer gate's decision of the caller does not count.
        const overrides = { ...(deps.overrides ?? readOverrides)(), outer: null };
        return buildPowerView({
            inputs: deps.store.read(),
            snapshot,
            gates: listGates({ daemonTasks: deps.daemonTasks() }),
            overrides,
            now,
            assumed: assume !== undefined,
        });
    };
    const view = async (assume?: PowerAssume): Promise<PowerView> => {
        const now = deps.now();
        return build({ read: await deps.readSignals([...POWER_SIGNAL_NAMES]), now, assume });
    };
    /** The view after a write: the write stands when the read fails, and the view then holds a failed reading. */
    const viewAfterWrite = async (): Promise<PowerView> => {
        const now = deps.now();
        const read = await deps.readSignals([...POWER_SIGNAL_NAMES]).catch((err: unknown) =>
            failedSnapshot({
                names: POWER_SIGNAL_NAMES,
                at: now,
                reason: err instanceof Error ? err.message : String(err),
            })
        );
        return build({ read, now });
    };

    return {
        view: (params) => view(params.assume),
        async apply(params) {
            await deps.store.apply(params.ops.map(toPolicyOp), params.by, {
                expectedRevision: params.expectedRevision,
            });
            return viewAfterWrite();
        },
        async pause(params) {
            await deps.store.pause(params);
            return viewAfterWrite();
        },
        async resume(params) {
            await deps.store.resume(params);
            return viewAfterWrite();
        },
    };
}
