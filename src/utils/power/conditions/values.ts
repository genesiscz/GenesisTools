import { z } from "zod";

/** How the editor and the CLI take a value: the hub builds its condition form from these. */
export type ConditionInput =
    | { kind: "enum"; values: readonly string[] }
    | { kind: "number"; unit: string; min: number; max: number }
    | { kind: "flag" }
    | { kind: "boolean" }
    | { kind: "names" };

/** The value of a condition in the config, and the field that asks for it. */
export interface ConditionValue<V> {
    schema: z.ZodType<V>;
    input: ConditionInput;
}

export function numberFrom(min: number, max: number, unit: string): ConditionValue<number> {
    return { schema: z.number().min(min).max(max), input: { kind: "number", unit, min, max } };
}

/** It is there or it is not: `draining`. */
export const flag: ConditionValue<true> = { schema: z.literal(true), input: { kind: "flag" } };

export const yesNo: ConditionValue<boolean> = { schema: z.boolean(), input: { kind: "boolean" } };

export const appNames: ConditionValue<string[]> = {
    schema: z.array(z.string().min(1)).min(1),
    input: { kind: "names" },
};

export function oneOf<const T extends readonly [string, ...string[]]>(values: T): ConditionValue<T[number]> {
    return { schema: z.enum(values), input: { kind: "enum", values } };
}
