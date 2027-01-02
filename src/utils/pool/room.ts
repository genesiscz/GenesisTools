import { conditionKeys, evaluateCondition } from "@genesiscz/utils/power/conditions";
import { firstMatch, ruleConditions, signalsOf } from "@genesiscz/utils/power/rule";
import type { PowerSignalName } from "@genesiscz/utils/power/signals";
import type { PowerSnapshot } from "@genesiscz/utils/power/snapshot";
import type { PowerCondition, PowerPolicy } from "@genesiscz/utils/power/types";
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

/** The power signals that the modes ask for. Nothing else is read. */
export function modeSignals(modes: readonly PoolMode[], power: PowerPolicy): PowerSignalName[] {
    return signalsOf(modes.flatMap(({ when }) => (when ? (ruleConditions(power, when) ?? []) : [])));
}

/** Pure: the mode and its room, from the config, one reading and the choice by hand. */
export function roomNow(input: {
    policy: PoolPolicy;
    power: PowerPolicy;
    mac: PowerSnapshot;
    chosen: ChosenMode | null;
    /** The time at which a choice is over or not: a shared reading of the Mac can be some seconds old. */
    now: number;
}): RoomNow {
    const modes = modesOf(input.policy);
    const { mode, because } = chosenMode(modes, input.chosen, input.now) ?? fittingMode(modes, input.power, input.mac);
    return { mode, because, room: { cores: mode.cores, felt: Math.min(mode.felt, mode.cores) } };
}

function chosenMode(modes: readonly PoolMode[], chosen: ChosenMode | null, now: number): Omit<RoomNow, "room"> | null {
    const isOver = !chosen || (chosen.until !== null && chosen.until <= now);
    const mode = isOver ? undefined : modes.find(({ name }) => name === chosen.mode);
    return mode ? { mode, because: chosen?.by === "agent" ? "an agent asked for it" : "chosen by hand" } : null;
}

/** Whether one of the terms of a condition has an answer, and the answer is no. */
function hasFalseTerm(condition: PowerCondition, mac: PowerSnapshot): boolean {
    const keys = conditionKeys(condition);
    return keys.some((key) => {
        const term = { ...condition };

        for (const other of keys.filter((name) => name !== key)) {
            delete term[other];
        }

        const result = evaluateCondition(term, mac);
        return !result.match && result.unknown.length === 0;
    });
}

function fittingMode(modes: readonly PoolMode[], power: PowerPolicy, mac: PowerSnapshot): Omit<RoomNow, "room"> {
    for (const mode of modes) {
        if (!mode.when) {
            return { mode, because: "no other mode fits" };
        }

        const result = firstMatch(ruleConditions(power, mode.when) ?? [], mac);

        if (result.matched) {
            return { mode, because: result.reasons.join(" and ") };
        }

        // A Mac that does not say whether somebody is there is treated as if somebody were.
        const unsure = result.unknown.find(
            ({ condition }) => condition.inUse !== undefined && !hasFalseTerm(condition, mac)
        );

        if (unsure) {
            return { mode, because: unsure.reasons.join(" and ") };
        }
    }

    return { mode: modes[modes.length - 1], because: "no other mode fits" };
}
