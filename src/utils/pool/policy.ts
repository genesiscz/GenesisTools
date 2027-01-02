import { gateRuleSchema } from "@genesiscz/utils/power/policy";
import { z } from "zod";
import { type KindRow, POOL_KINDS } from "./kinds";

export const POOL_STATES = ["off", "yield", "on"] as const;
/** off: nothing. yield: the class and the keys. on: also a number of workers that follows what is free. */
export type PoolState = (typeof POOL_STATES)[number];

const id = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const cores = z.number().int().min(1).max(256);
const flag = z.string().startsWith("-");

const kindEntrySchema = z.strictObject({
    title: z.string().optional(),
    cores: cores.optional(),
    class: z.enum(["utility", "normal"]).optional(),
    starts: z.array(z.string().min(2)).optional(),
    key: z.strictObject({ name: id, of: z.enum(["folder", "mac"]) }).optional(),
    workers: z.strictObject({ flag: flag.nullable(), own: z.array(flag) }).optional(),
});

const modeSchema = z.strictObject({
    /** The rule of a power gate: a preset by name, or conditions. None: always. */
    when: gateRuleSchema.optional(),
    /** For all jobs together. */
    cores,
    /** Of these, for jobs that the person can feel. */
    felt: cores,
});

/** The range is that of the power condition `inUse`. */
export const awayAfterMinutes = z.number().int().min(1).max(240);
export const AWAY_AFTER_MINUTES = 1;

/** `pool` in the GenesisTools config, beside `power`. */
export const poolPolicySchema = z.strictObject({
    state: z.enum(POOL_STATES).default("off"),
    /** Minutes without a key or the pointer after which nobody counts as at the Mac: the mode `away`. */
    awayAfterMinutes: awayAfterMinutes.optional(),
    /** Changes of a shipped mode by its name, or a mode of the owner. Those come first, in the order of the file. */
    modes: z.record(id, modeSchema.partial()).optional(),
    /** Changes of a shipped row, or a whole new row. */
    kinds: z.record(id, kindEntrySchema).optional(),
});

export type PoolPolicy = z.infer<typeof poolPolicySchema>;
export type PoolMode = z.infer<typeof modeSchema> & { name: string };

/** The first that fits is the mode. `low` is also what `tools pool quiet` chooses by hand. */
export const shippedModes = (minutes: number = AWAY_AFTER_MINUTES): readonly PoolMode[] => [
    {
        name: "low",
        when: { holdWhen: [{ on: "battery" }, { lowPowerMode: true }, { thermalNotNominal: true }] },
        cores: 6,
        felt: 3,
    },
    { name: "here", when: { holdWhen: [{ inUse: minutes }] }, cores: 16, felt: 6 },
    { name: "away", cores: 16, felt: 16 },
];

export interface ReadPolicy {
    policy: PoolPolicy;
    /** Why the key could not be used. The pool is off then, and every command runs as without it. */
    problem: string | null;
}

export function readPoolPolicy(raw: unknown): ReadPolicy {
    const parsed = poolPolicySchema.safeParse(raw ?? {});
    return parsed.success
        ? { policy: parsed.data, problem: null }
        : { policy: { state: "off" }, problem: z.prettifyError(parsed.error) };
}

export function modesOf(policy: PoolPolicy): PoolMode[] {
    const changes = policy.modes ?? {};
    const modes = shippedModes(policy.awayAfterMinutes);
    const shipped = new Set(modes.map((mode) => mode.name));
    const own = Object.entries(changes)
        .filter(([name]) => !shipped.has(name))
        .map(([name, change]): PoolMode => ({ cores: 6, felt: 3, ...change, name }));
    return [...own, ...modes.map((mode) => ({ ...mode, ...changes[mode.name] }))];
}

export function kindsOf(policy: PoolPolicy): Record<string, KindRow> {
    const rows: Record<string, KindRow> = { ...POOL_KINDS };

    for (const [kind, change] of Object.entries(policy.kinds ?? {})) {
        // Own rows only: `constructor` is a name for a kind too, and every object has one.
        const base: KindRow = Object.hasOwn(rows, kind)
            ? rows[kind]
            : { title: kind, cores: 4, class: "normal", starts: [] };
        rows[kind] = { ...base, ...change };
    }

    return rows;
}
