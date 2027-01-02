import type { PowerSignalName, PowerSignals, PowerSnapshot } from "@genesiscz/utils/macos/power";
import { z } from "zod";
import type { PowerCondition } from "./types";

export type ConditionKey = keyof PowerCondition;

/** How the editor and the CLI take a value: the hub builds its condition form from these. */
export type ConditionInput =
    | { kind: "enum"; values: readonly string[] }
    | { kind: "number"; unit: string; min: number; max: number }
    | { kind: "flag" }
    | { kind: "boolean" }
    | { kind: "names" };

export interface ConditionDef<V> {
    /** The signal it reads; only that signal is read for it. */
    signal: PowerSignalName;
    /** The CLI token: `--when on=battery,below=90`. */
    token: string;
    label: string;
    input: ConditionInput;
    schema: z.ZodType<V>;
    /** true or false; null when its signal was not read or failed (the key then never matches). */
    test(value: V, snapshot: PowerSnapshot): boolean | null;
    /** The phrase after "because" in the hold sentence. */
    describe(value: V, snapshot: PowerSnapshot): string;
}

/** A signal's value, or null when it was not read or its read failed. */
export function signalValue<K extends PowerSignalName>(snapshot: PowerSnapshot, name: K): PowerSignals[K] | null {
    const read = snapshot.signals[name];
    if (!read?.ok) {
        return null;
    }

    return read.value;
}

function percentOf(snapshot: PowerSnapshot): number | null {
    return signalValue(snapshot, "battery")?.battery?.percent ?? null;
}

/**
 * One row per condition key. The mapped type makes a new key in `PowerCondition` fail to compile until it has its
 * signal, CLI token, editor input, schema, test and sentence.
 */
type ConditionValues = Required<PowerCondition>;

export const CONDITIONS: { [K in ConditionKey]-?: ConditionDef<ConditionValues[K]> } = {
    on: {
        signal: "battery",
        token: "on",
        label: "Power source is",
        input: { kind: "enum", values: ["battery", "ac"] },
        schema: z.enum(["battery", "ac"]),
        test: (value, snapshot) => {
            const battery = signalValue(snapshot, "battery");
            if (!battery) {
                return null;
            }

            // A UPS is neither: a rule for wall power must not run while the UPS feeds the Mac.
            return battery.source === value;
        },
        describe: (value) => (value === "battery" ? "the Mac is on battery" : "the Mac is on AC power"),
    },
    batteryBelow: {
        signal: "battery",
        token: "below",
        label: "Battery under",
        input: { kind: "number", unit: "%", min: 1, max: 100 },
        schema: z.number().min(1).max(100),
        test: (value, snapshot) => {
            const battery = signalValue(snapshot, "battery");
            if (!battery) {
                return null;
            }

            return battery.battery !== null && battery.battery.percent < value;
        },
        describe: (value, snapshot) => `the battery is at ${percentOf(snapshot)}% (under ${value}%)`,
    },
    adapterWattsBelow: {
        signal: "battery",
        token: "adapter-below",
        label: "Charger rated under",
        input: { kind: "number", unit: "W", min: 1, max: 500 },
        schema: z.number().min(1).max(500),
        test: (value, snapshot) => {
            const battery = signalValue(snapshot, "battery");
            if (!battery) {
                return null;
            }

            const rated = battery.adapter?.ratedWatts ?? null;
            return battery.source !== "battery" && rated !== null && rated < value;
        },
        describe: (value, snapshot) =>
            `the charger is rated ${signalValue(snapshot, "battery")?.adapter?.ratedWatts} W (under ${value} W)`,
    },
    draining: {
        signal: "battery",
        token: "draining",
        label: "Battery gives power",
        input: { kind: "flag" },
        schema: z.literal(true),
        test: (_value, snapshot) => {
            const battery = signalValue(snapshot, "battery");
            if (!battery) {
                return null;
            }

            return battery.battery?.state === "discharging" || (battery.flow.batteryWatts ?? 0) > 0;
        },
        describe: (_value, snapshot) => {
            const battery = signalValue(snapshot, "battery");
            if (battery?.source === "battery") {
                return "the battery gives power";
            }

            return `the battery gives ${battery?.flow.batteryWatts ?? 0} W beside the charger`;
        },
    },
    lidClosed: {
        signal: "lid",
        token: "lid-closed",
        label: "Lid closed",
        input: { kind: "boolean" },
        schema: z.boolean(),
        test: (value, snapshot) => {
            const lid = signalValue(snapshot, "lid");
            if (!lid) {
                return null;
            }

            // A Mac without a lid has none to close.
            return (lid.lidClosed ?? false) === value;
        },
        describe: (value) => (value ? "the lid is closed" : "the lid is open"),
    },
    keepAwake: {
        signal: "keepAwake",
        token: "keep-awake",
        label: "Kept awake by an app",
        input: { kind: "boolean" },
        schema: z.boolean(),
        test: (value, snapshot) => {
            const keepAwake = signalValue(snapshot, "keepAwake");
            if (!keepAwake) {
                return null;
            }

            return keepAwake.active === value;
        },
        describe: (value, snapshot) =>
            value
                ? `${signalValue(snapshot, "keepAwake")?.by.join(", ")} keeps the Mac awake`
                : "no app keeps the Mac awake",
    },
    keepAwakeBy: {
        signal: "keepAwake",
        token: "keep-awake-by",
        label: "Kept awake by one of",
        input: { kind: "names" },
        schema: z.array(z.string().min(1)).min(1),
        test: (value, snapshot) => {
            const keepAwake = signalValue(snapshot, "keepAwake");
            if (!keepAwake) {
                return null;
            }

            return keepAwakeMatches(value, snapshot).length > 0;
        },
        describe: (value, snapshot) => `${keepAwakeMatches(value, snapshot).join(", ")} keeps the Mac awake`,
    },
    lowPowerMode: {
        signal: "powerMode",
        token: "low-power",
        label: "Low Power Mode",
        input: { kind: "boolean" },
        schema: z.boolean(),
        test: (value, snapshot) => {
            const mode = signalValue(snapshot, "powerMode")?.mode ?? null;
            if (mode === null) {
                return null;
            }

            return (mode === "low") === value;
        },
        describe: (value) => (value ? "Low Power Mode is on" : "Low Power Mode is off"),
    },
    thermalNotNominal: {
        signal: "thermal",
        token: "hot",
        label: "Thermal state is not nominal",
        input: { kind: "flag" },
        schema: z.literal(true),
        test: (_value, snapshot) => {
            const thermal = signalValue(snapshot, "thermal");
            if (!thermal) {
                return null;
            }

            return !thermal.nominal;
        },
        describe: (_value, snapshot) => {
            const thermal = signalValue(snapshot, "thermal");
            const limit = thermal?.cpuSpeedLimit ?? null;
            return limit === null
                ? `the thermal level is ${thermal?.level}`
                : `the thermal level is ${thermal?.level} and the CPU is limited to ${limit}%`;
        },
    },
    systemWattsAbove: {
        signal: "battery",
        token: "system-above",
        label: "The Mac draws over",
        input: { kind: "number", unit: "W", min: 1, max: 1000 },
        schema: z.number().min(1).max(1000),
        test: (value, snapshot) => {
            const draw = signalValue(snapshot, "battery")?.flow.systemWatts ?? null;
            if (draw === null) {
                return null;
            }

            return draw > value;
        },
        describe: (value, snapshot) =>
            `the Mac draws ${signalValue(snapshot, "battery")?.flow.systemWatts} W (over ${value} W)`,
    },
    wallWattsBelow: {
        signal: "battery",
        token: "wall-below",
        label: "The wall gives under",
        input: { kind: "number", unit: "W", min: 0, max: 1000 },
        schema: z.number().min(0).max(1000),
        test: (value, snapshot) => {
            const wall = signalValue(snapshot, "battery")?.flow.wallWatts ?? null;
            if (wall === null) {
                return null;
            }

            return wall < value;
        },
        describe: (value, snapshot) =>
            `the wall gives ${signalValue(snapshot, "battery")?.flow.wallWatts} W (under ${value} W)`,
    },
    inUse: {
        signal: "presence",
        token: "in-use",
        label: "Somebody used the Mac in the last",
        input: { kind: "number", unit: "min", min: 1, max: 240 },
        schema: z.number().min(1).max(240),
        test: (value, snapshot) => {
            const presence = signalValue(snapshot, "presence");
            if (!presence) {
                return null;
            }

            if (presence.locked === true) {
                return false;
            }

            // No idle time means a Mac too busy to answer, the worst moment to start heavy work.
            return presence.idleSeconds === null || presence.idleSeconds < value * 60;
        },
        describe: (value, snapshot) => {
            const presence = signalValue(snapshot, "presence");
            const idle = presence?.idleSeconds ?? null;
            return idle === null
                ? "the Mac did not say when it was last used"
                : `somebody used the Mac ${idle < 60 ? `${idle} s` : `${Math.floor(idle / 60)} min`} ago${presence?.isAtLeast ? " or earlier" : ""} (under ${value} min)`;
        },
    },
};

/** The presence of an empty chair: what `--assume away` means, and how a job that waited too long is decided. */
export const NOBODY_THERE = { idleSeconds: 86_400, locked: false } as const;

export function assumeNobodyThere(snapshot: PowerSnapshot): PowerSnapshot {
    return { ...snapshot, signals: { ...snapshot.signals, presence: { ok: true, value: NOBODY_THERE } } };
}

function keepAwakeMatches(names: readonly string[], snapshot: PowerSnapshot): string[] {
    const wanted = new Set(names.map((name) => name.toLowerCase()));
    const owners = signalValue(snapshot, "keepAwake")?.owners ?? [];
    return [...new Set(owners.filter((owner) => wanted.has(owner.name.toLowerCase())).map((owner) => owner.name))];
}

export function isConditionKey(key: string): key is ConditionKey {
    return Object.hasOwn(CONDITIONS, key);
}

export const CONDITION_KEYS: ConditionKey[] = Object.keys(CONDITIONS).filter(isConditionKey);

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

    return runDef({ def: CONDITIONS[input.key], value, snapshot: input.snapshot });
}

function runDef<V>(input: {
    def: ConditionDef<V>;
    value: V;
    snapshot: PowerSnapshot;
}): { match: boolean; reason: string } | null {
    const result = input.def.test(input.value, input.snapshot);
    if (result === null) {
        return null;
    }

    return { match: result, reason: result ? input.def.describe(input.value, input.snapshot) : "" };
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
