import type { SignalRead } from "@genesiscz/utils/macos/power";
import type { PowerSignalName, PowerSignals } from "./signals";

export type PowerSignalReads = { [K in PowerSignalName]?: SignalRead<PowerSignals[K]> };

/** One reading of the Mac: a signal is missing when nobody asked for it, and says why when its read failed. */
export interface PowerSnapshot {
    /** When it was read (epoch ms). */
    at: number;
    signals: PowerSignalReads;
}

/** A signal's value, or null when it was not read or its read failed. */
export function signalValue<K extends PowerSignalName>(snapshot: PowerSnapshot, name: K): PowerSignals[K] | null {
    const read = snapshot.signals[name];
    if (!read?.ok) {
        return null;
    }

    return read.value;
}
