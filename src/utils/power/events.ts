import type { ThermalSignal } from "@genesiscz/utils/macos/power";
import { gateEntries } from "./policy";
import { BUILTIN_PRESETS } from "./presets";
import { type PowerSnapshot, signalValue } from "./snapshot";
import type { PowerCondition, PowerPolicy } from "./types";

export type PowerEventKind =
    | "source"
    | "charge"
    | "lid"
    | "keep-awake"
    | "power-mode"
    | "thermal"
    | "battery-threshold";

/** One transition between two readings. `from` and `to` are short, low-cardinality words (metric dims). */
export interface PowerEvent {
    kind: PowerEventKind;
    from: string;
    to: string;
    /** The app for keep-awake, the threshold for a crossing. */
    detail: string | null;
    at: number;
}

/** The `batteryBelow` values used by any preset or gate rule: the thresholds a crossing is reported for. */
export function policyThresholds(policy: PowerPolicy): number[] {
    const conditions: PowerCondition[] = [
        ...Object.values(BUILTIN_PRESETS).flatMap((preset): PowerCondition[] => [...preset.holdWhen]),
        ...Object.values(policy.presets).flatMap((preset) => preset.holdWhen),
        ...gateEntries(policy).flatMap((entry) => ("holdWhen" in entry.rule ? entry.rule.holdWhen : [])),
    ];
    const values = conditions.map((condition) => condition.batteryBelow).filter((value) => value !== undefined);
    return [...new Set(values)].sort((a, b) => a - b);
}

/** The thermal endpoint of an event: the level, or `throttled` while the level reads nominal but the CPU is limited. */
function thermalState(thermal: ThermalSignal): string {
    return thermal.level === "nominal" && !thermal.nominal ? "throttled" : thermal.level;
}

function change(input: {
    kind: PowerEventKind;
    from: string;
    to: string;
    detail?: string | null;
    at: number;
}): PowerEvent {
    return { kind: input.kind, from: input.from, to: input.to, detail: input.detail ?? null, at: input.at };
}

/**
 * Pure: the transitions from `prev` to `next`. Only signals read in both snapshots count; a failed read is no
 * transition. Battery crossings are reported for each threshold (`policyThresholds`).
 */
export function diffSnapshots(prev: PowerSnapshot, next: PowerSnapshot, thresholds: readonly number[]): PowerEvent[] {
    const events: PowerEvent[] = [];
    const at = next.at;
    const before = signalValue(prev, "battery");
    const after = signalValue(next, "battery");
    if (before && after) {
        if (before.source !== after.source) {
            events.push(change({ kind: "source", from: before.source, to: after.source, at }));
        }

        const stateBefore = before.battery?.state ?? "none";
        const stateAfter = after.battery?.state ?? "none";
        if (stateBefore !== stateAfter) {
            events.push(change({ kind: "charge", from: stateBefore, to: stateAfter, at }));
        }

        const p0 = before.battery?.percent ?? null;
        const p1 = after.battery?.percent ?? null;
        if (p0 !== null && p1 !== null) {
            for (const threshold of thresholds) {
                if (p0 >= threshold && p1 < threshold) {
                    events.push(
                        change({
                            kind: "battery-threshold",
                            from: `>=${threshold}`,
                            to: `<${threshold}`,
                            detail: `${threshold}%`,
                            at,
                        })
                    );
                } else if (p0 < threshold && p1 >= threshold) {
                    events.push(
                        change({
                            kind: "battery-threshold",
                            from: `<${threshold}`,
                            to: `>=${threshold}`,
                            detail: `${threshold}%`,
                            at,
                        })
                    );
                }
            }
        }
    }

    const lidBefore = signalValue(prev, "lid");
    const lidAfter = signalValue(next, "lid");
    if (lidBefore && lidAfter && (lidBefore.lidClosed ?? false) !== (lidAfter.lidClosed ?? false)) {
        const word = (closed: boolean | null): string => (closed ? "closed" : "open");
        events.push(change({ kind: "lid", from: word(lidBefore.lidClosed), to: word(lidAfter.lidClosed), at }));
    }

    const awakeBefore = signalValue(prev, "keepAwake");
    const awakeAfter = signalValue(next, "keepAwake");
    if (awakeBefore && awakeAfter) {
        const was = new Set(awakeBefore.by);
        const is = new Set(awakeAfter.by);
        for (const name of awakeAfter.by) {
            if (!was.has(name)) {
                events.push(change({ kind: "keep-awake", from: "stopped", to: "started", detail: name, at }));
            }
        }

        for (const name of awakeBefore.by) {
            if (!is.has(name)) {
                events.push(change({ kind: "keep-awake", from: "started", to: "stopped", detail: name, at }));
            }
        }
    }

    const modeBefore = signalValue(prev, "powerMode");
    const modeAfter = signalValue(next, "powerMode");
    if (modeBefore && modeAfter && modeBefore.mode !== modeAfter.mode) {
        events.push(
            change({ kind: "power-mode", from: modeBefore.mode ?? "unknown", to: modeAfter.mode ?? "unknown", at })
        );
    }

    const thermalBefore = signalValue(prev, "thermal");
    const thermalAfter = signalValue(next, "thermal");
    if (thermalBefore && thermalAfter && thermalState(thermalBefore) !== thermalState(thermalAfter)) {
        events.push(change({ kind: "thermal", from: thermalState(thermalBefore), to: thermalState(thermalAfter), at }));
    }

    return events;
}

/** One line for `monitor`: "the Mac moved from ac to battery". */
export function describeEvent(event: PowerEvent): string {
    switch (event.kind) {
        case "source":
            return `the Mac moved from ${event.from} to ${event.to}`;
        case "charge":
            return `the battery went from ${event.from} to ${event.to}`;
        case "battery-threshold":
            return event.to.startsWith("<")
                ? `the battery fell under ${event.detail}`
                : `the battery rose to ${event.detail} or more`;
        case "lid":
            return `the lid is ${event.to}`;
        case "keep-awake":
            return `${event.detail} ${event.to === "started" ? "started" : "stopped"} keeping the Mac awake`;
        case "power-mode":
            return `the power mode went from ${event.from} to ${event.to}`;
        case "thermal":
            return `the thermal level went from ${event.from} to ${event.to}`;
    }
}
