import type { ClipEffect } from "./clip-effect";
import type { StreamerMemory } from "./streamer-memory";

const SILENT_AFTER_DROPS = 5;
/** Each drop in a row takes this much of the score, so a doubtful proposal goes first and a strong one stays. */
const DROP_COST = 0.12;

/** 1 for an effect that this streamer's clips never lost, less after each drop in a row, 0 when it is silent. */
export function habit(effect: Pick<ClipEffect, "id" | "guard">, memory: StreamerMemory | null): number {
    const drops = memory?.effects[effect.id]?.droppedInARow ?? 0;

    if (effect.guard) {
        return 1;
    }

    return drops >= SILENT_AFTER_DROPS ? 0 : 1 - drops * DROP_COST;
}

/** The streamer's memory after one answer. An accepted proposal ends a row of drops. */
export function learn(memory: StreamerMemory, effectId: string, answer: "accepted" | "dropped"): StreamerMemory {
    const known = memory.effects[effectId] ?? { accepted: 0, dropped: 0, droppedInARow: 0 };
    const next =
        answer === "accepted"
            ? { ...known, accepted: known.accepted + 1, droppedInARow: 0 }
            : { ...known, dropped: known.dropped + 1, droppedInARow: known.droppedInARow + 1 };
    return { ...memory, effects: { ...memory.effects, [effectId]: next } };
}

/** The person took a drop back, so it taught nothing. */
export function forgetDrop(memory: StreamerMemory, effectId: string): StreamerMemory {
    const known = memory.effects[effectId];

    if (!known) {
        return memory;
    }

    const next = {
        ...known,
        dropped: Math.max(0, known.dropped - 1),
        droppedInARow: Math.max(0, known.droppedInARow - 1),
    };
    return { ...memory, effects: { ...memory.effects, [effectId]: next } };
}
