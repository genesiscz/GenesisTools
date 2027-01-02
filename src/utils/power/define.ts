import type { SignalRead } from "@genesiscz/utils/macos/power";
import type { z } from "zod";
import type { PowerCondition } from "./conditions";
import type { ConditionInput, ConditionValue } from "./conditions/values";
import type { PowerSignalName, PowerSignals } from "./signals";
import { type PowerSnapshot, signalValue } from "./snapshot";

/**
 * The four things a power rule is made of. A detector reads one fact about the Mac, a condition compares that fact with
 * a number, a preset names a set of conditions, and a gate names the work that they hold. Each `definePower…()` call is
 * one object in one file, and the tables (`signals.ts`, `conditions.ts`) are what the rest of the module reads.
 */

// ─── Detectors ──────────────────────────────────────────────────────────────

/** One line of the status: a label, and the fact in words. */
export type StatusRow = [label: string, text: string];

export type Assumed<Shape extends z.ZodRawShape> = Partial<z.infer<z.ZodObject<Shape>>>;

/** One word of `--assume`: how the help shows it, and what it sets. */
export interface AssumeWord<Shape extends z.ZodRawShape> {
    help: string;
    /** The keys that `word` or `word=value` sets; null when this is not that word. */
    parse(word: string, value: string | undefined): Assumed<Shape> | null;
}

/** How `--assume` makes up a value of the signal. */
export interface DetectorAssume<T, Shape extends z.ZodRawShape> {
    /** The keys of `PowerAssume` that belong to this signal. */
    shape: Shape;
    words: readonly AssumeWord<Shape>[];
    /** The value for these keys, laid over the real one; null when none of them is set. */
    lay(assume: Assumed<Shape>, real: T | null): T | null;
}

/** Reads one fact about the Mac. No tool reads `pmset` or the load average itself. */
export abstract class PowerDetector<T, Shape extends z.ZodRawShape = z.ZodRawShape> {
    /** The row of the status that says why, when the read failed. */
    abstract readonly label: string;
    abstract readonly assume: DetectorAssume<T, Shape>;

    /** The fact, or the reason why the Mac did not say. */
    abstract read(): Promise<SignalRead<T>>;

    abstract rows(value: T): StatusRow[];

    /** Its words in a line of the monitor; null when there is nothing to say. */
    short(_value: T): string | null {
        return null;
    }
}

export interface DefinedDetector<Id extends string, T, Shape extends z.ZodRawShape> {
    readonly id: Id;
    readonly detector: PowerDetector<T, Shape>;
}

export function definePowerDetector<const Id extends string, T, Shape extends z.ZodRawShape>(
    id: Id,
    detector: PowerDetector<T, Shape>
): DefinedDetector<Id, T, Shape> {
    return { id, detector };
}

/** The table. The key of a row must be the id of its detector, or the call does not compile. */
export function definePowerDetectors<
    T extends { readonly [K in keyof T]: DefinedDetector<K & string, unknown, z.ZodRawShape> },
>(table: T): T {
    return table;
}

// ─── Conditions ─────────────────────────────────────────────────────────────

export interface ConditionSpec<V, S extends PowerSignalName> {
    /** The signal it compares; only that signal is read for it. */
    reads: S;
    /** The word of the command line: `--when on=battery,below=90`. */
    word: string;
    label: string;
    value: ConditionValue<V>;
    /** Null when the reading does not say (the condition then never holds). */
    holds(limit: V, now: PowerSignals[S]): boolean | null;
    /** What the Mac says now, after "because": "the battery is at 40% (under 90%)". */
    says(limit: V, now: PowerSignals[S]): string;
    /** The condition itself, whatever the Mac says: "the battery is under 90%". */
    rule(limit: V): string;
}

/** Compares one signal with the number of a rule, and says both in words. */
export class PowerRuler<Key extends string, V, S extends PowerSignalName = PowerSignalName> {
    readonly signal: S;
    readonly token: string;
    readonly label: string;
    readonly input: ConditionInput;
    readonly schema: z.ZodType<V>;

    constructor(
        readonly key: Key,
        private readonly spec: ConditionSpec<V, S>
    ) {
        this.signal = spec.reads;
        this.token = spec.word;
        this.label = spec.label;
        this.input = spec.value.input;
        this.schema = spec.value.schema;
    }

    /** True or false; null when its signal was not read, failed, or does not say. */
    test(limit: V, snapshot: PowerSnapshot): boolean | null {
        const now = signalValue(snapshot, this.signal);
        return now === null ? null : this.spec.holds(limit, now);
    }

    describe(limit: V, snapshot: PowerSnapshot): string {
        const now = signalValue(snapshot, this.signal);
        return now === null ? this.spec.rule(limit) : this.spec.says(limit, now);
    }

    rule(limit: V): string {
        return this.spec.rule(limit);
    }
}

export function definePowerCondition<const Key extends string, V, S extends PowerSignalName>(
    key: Key,
    spec: ConditionSpec<V, S>
): PowerRuler<Key, V, S> {
    return new PowerRuler(key, spec);
}

/** The table. The key of a row must be the key of its condition: it is also the key in the config. */
export function definePowerConditions<T extends { readonly [K in keyof T]: { readonly key: K } }>(table: T): T {
    return table;
}

// ─── Presets and gates ──────────────────────────────────────────────────────

/** A name for a set of conditions. Any of them holds the work. */
export function definePowerPreset(spec: { explain: string; holdWhen: readonly PowerCondition[] }): {
    readonly description: string;
    readonly holdWhen: readonly PowerCondition[];
} {
    return { description: spec.explain, holdWhen: spec.holdWhen };
}

/** The work of a background task or a job, in words a person knows. */
export interface PowerGateName {
    readonly id: `daemon.${string}` | `job.${string}`;
    readonly title: string;
    /** What it does, in one or two sentences. */
    readonly explain: string;
}

/** A task names itself where it lives: `src/<tool>/power.ts`. `src/power/lib/gates.ts` collects them. */
export function definePowerGate(id: PowerGateName["id"], words: { title: string; explain: string }): PowerGateName {
    return { id, ...words };
}
