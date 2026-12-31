import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { type PowerSignalName, type PowerSnapshot, readPowerSignals } from "@genesiscz/utils/macos/power";
import { conditionSignals, emptySnapshot, evaluateCondition } from "@genesiscz/utils/power";
import { presetDef } from "@genesiscz/utils/power/policy";
import type { GateRule, PowerCondition, PowerPolicy } from "@genesiscz/utils/power/types";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import { modesOf, type PoolMode, type PoolPolicy } from "./policy";
import type { Room } from "./turns";

/** The mode that somebody chose by hand (`tools pool quiet 2h`). */
export interface ChosenMode {
    mode: string;
    /** Epoch ms, or null for "until `auto`". */
    until: number | null;
    /** An agent may only ask for quiet, and never ends a choice of the owner. */
    by: "owner" | "agent";
}

export interface RoomNow {
    mode: PoolMode;
    /** "somebody used the Mac 12 s ago", or "chosen by hand". */
    because: string;
    room: Room;
}

function conditionsOf(rule: GateRule, power: PowerPolicy): PowerCondition[] {
    return [...("holdWhen" in rule ? rule.holdWhen : (presetDef(power, rule.preset)?.holdWhen ?? []))];
}

/** The power signals that the modes ask for. Nothing else is read. */
export function modeSignals(modes: readonly PoolMode[], power: PowerPolicy): PowerSignalName[] {
    return [...new Set(modes.flatMap(({ when }) => (when ? conditionsOf(when, power).flatMap(conditionSignals) : [])))];
}

const READING_MS = 5_000;

function isSnapshot(value: unknown): value is PowerSnapshot {
    return (
        typeof value === "object" &&
        value !== null &&
        "at" in value &&
        typeof value.at === "number" &&
        "signals" in value &&
        typeof value.signals === "object" &&
        value.signals !== null
    );
}

/** One reading of the Mac for every waiter: one of them reads (about 60 ms), the others take its file for 5 s. */
export async function readMac(signals: readonly PowerSignalName[], path: string): Promise<PowerSnapshot> {
    const at = Date.now();

    if (signals.length === 0) {
        return emptySnapshot(at);
    }

    try {
        const before: unknown = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });

        if (isSnapshot(before) && at >= before.at && at - before.at < READING_MS) {
            const known = new Set(Object.keys(before.signals));

            if (signals.every((name) => known.has(name))) {
                return before;
            }
        }
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error, path }, "pool: the last reading of the Mac could not be used");
        }
    }

    const snapshot = await readPowerSignals(signals);
    mkdirSync(dirname(path), { recursive: true });
    atomicWriteFileSync(path, SafeJSON.stringify(snapshot));
    return snapshot;
}

/** Pure: the mode and its room, from the config, one reading and the choice by hand. */
export function roomNow(input: {
    policy: PoolPolicy;
    power: PowerPolicy;
    mac: PowerSnapshot;
    chosen: ChosenMode | null;
}): RoomNow {
    const modes = modesOf(input.policy);
    const { mode, because } =
        chosenMode(modes, input.chosen, input.mac.at) ?? fittingMode(modes, input.power, input.mac);
    return { mode, because, room: { cores: mode.cores, felt: Math.min(mode.felt, mode.cores) } };
}

function chosenMode(modes: readonly PoolMode[], chosen: ChosenMode | null, now: number): Omit<RoomNow, "room"> | null {
    const isOver = !chosen || (chosen.until !== null && chosen.until <= now);
    const mode = isOver ? undefined : modes.find(({ name }) => name === chosen.mode);
    return mode ? { mode, because: chosen?.by === "agent" ? "an agent asked for it" : "chosen by hand" } : null;
}

function fittingMode(modes: readonly PoolMode[], power: PowerPolicy, mac: PowerSnapshot): Omit<RoomNow, "room"> {
    for (const mode of modes) {
        if (!mode.when) {
            return { mode, because: "no other mode fits" };
        }

        for (const condition of conditionsOf(mode.when, power)) {
            const result = evaluateCondition(condition, mac);

            if (result.match) {
                return { mode, because: result.reasons.join(" and ") };
            }

            // A Mac that does not say whether somebody is there is treated as if somebody were.
            if (condition.inUse !== undefined && result.unknown.length > 0) {
                return { mode, because: result.unknown.join(" and ") };
            }
        }
    }

    return { mode: modes[modes.length - 1], because: "no other mode fits" };
}
