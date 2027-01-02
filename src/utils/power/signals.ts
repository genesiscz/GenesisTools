import { logger } from "@genesiscz/utils/logger";
import type { SignalRead } from "@genesiscz/utils/macos/power";
import { profiler } from "@genesiscz/utils/profile";
import type { z } from "zod";
import { type DefinedDetector, definePowerDetectors, type PowerDetector } from "./define";
import { battery } from "./detectors/battery";
import { keepAwake } from "./detectors/keep-awake";
import { lid } from "./detectors/lid";
import { load } from "./detectors/load";
import { powerMode } from "./detectors/power-mode";
import { presence } from "./detectors/presence";
import { thermal } from "./detectors/thermal";
import type { PowerSignalReads, PowerSnapshot } from "./snapshot";

const prof = profiler.scope("power");

/** Every fact a rule can read. A new one is a file in `detectors/` and a row here. */
export const DETECTORS = definePowerDetectors({ battery, lid, keepAwake, powerMode, thermal, presence, load });

type Detectors = typeof DETECTORS;
type ValueOf<D> = D extends DefinedDetector<string, infer T, infer _Shape> ? T : never;
type ShapeOf<D> = D extends DefinedDetector<string, infer _T, infer Shape> ? Shape : never;
type Together<U> = (U extends unknown ? (part: U) => void : never) extends (whole: infer I) => void ? I : never;

export type PowerSignalName = keyof Detectors;
/** Every signal by name, as its detector reads it. */
export type PowerSignals = { [K in PowerSignalName]: ValueOf<Detectors[K]> };
/** The keys of `--assume`, those of every detector together. */
export type AssumeShape = Together<ShapeOf<Detectors[PowerSignalName]>>;

/** The same table, in the form that a loop over the names can use. */
const table: { readonly [K in PowerSignalName]: { readonly detector: PowerDetector<PowerSignals[K], z.ZodRawShape> } } =
    DETECTORS;

export function isPowerSignalName(name: string): name is PowerSignalName {
    return Object.hasOwn(DETECTORS, name);
}

export const POWER_SIGNAL_NAMES: readonly PowerSignalName[] = Object.keys(DETECTORS).filter(isPowerSignalName);

export function detectorOf<K extends PowerSignalName>(name: K): PowerDetector<PowerSignals[K], z.ZodRawShape> {
    return table[name].detector;
}

/** Another reader for a signal; a test passes its own. */
export type PowerSignalReaders = { [K in PowerSignalName]?: () => Promise<SignalRead<PowerSignals[K]>> };

/** Reads the named signals at once (in parallel). A signal not named stays absent from the snapshot. */
export async function readPowerSignals(
    names: Iterable<PowerSignalName> = POWER_SIGNAL_NAMES,
    readers: PowerSignalReaders = {}
): Promise<PowerSnapshot> {
    const wanted = [...new Set(names)];
    const signals: PowerSignalReads = {};
    const at = Date.now();
    await prof.measureAsync(`read ${wanted.join(",")}`, () =>
        Promise.all(wanted.map((name) => readInto({ name, signals, readers })))
    );
    return { at, signals };
}

async function readInto<K extends PowerSignalName>(input: {
    name: K;
    signals: { [P in K]?: SignalRead<PowerSignals[P]> };
    readers: PowerSignalReaders;
}): Promise<void> {
    const other: (() => Promise<SignalRead<PowerSignals[K]>>) | undefined = input.readers[input.name];
    try {
        input.signals[input.name] = await (other ? other() : detectorOf(input.name).read());
    } catch (err) {
        logger.warn({ err, signal: input.name }, "power: a signal reader threw");
        input.signals[input.name] = { ok: false, reason: `the ${input.name} reader threw` };
    }
}
