import { defineApi, defineMethod, jsonSchemaOf } from "@genesiscz/utils/api-descriptor";
import type { JsonSchema } from "@genesiscz/utils/api-descriptor/render";
import { z } from "zod";
import { assumeSchema, assumeSnapshot, type PowerAssume } from "./assume";
import { checkGateKey, type GateInfo, listGates } from "./catalog";
import { decide, describeVerdict, resolveRule } from "./decide";
import type { PowerGateName } from "./define";
import { readOverrides } from "./gate";
import {
    copyPresetDef,
    domainSchema,
    gateRuleSchema,
    PAUSE_SCOPES,
    powerPolicySchema,
    presetDefSchema,
} from "./policy";
import { BUILTIN_PRESETS } from "./presets";
import { failedSnapshot } from "./reading";
import { POWER_SIGNAL_NAMES, type PowerSignalName } from "./signals";
import type { PowerSnapshot } from "./snapshot";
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

export { assumeSchema, assumeSnapshot, type PowerAssume, parseAssume } from "./assume";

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
    /** Jobs to list beside the named ones, without "job.". */
    jobs?: readonly string[];
    /** The names that the tools gave their work (`definePowerGate`). */
    names?: readonly PowerGateName[];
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
            gates: listGates({ daemonTasks: deps.daemonTasks(), jobs: deps.jobs, names: deps.names }),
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
