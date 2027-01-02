import type { SignalRead } from "@genesiscz/utils/macos/power";
import { z } from "zod";
import { type AssumeShape, detectorOf, POWER_SIGNAL_NAMES, type PowerSignalName, type PowerSignals } from "./signals";
import { type PowerSignalReads, type PowerSnapshot, signalValue } from "./snapshot";

/** Made-up power for a question: `check --assume battery,40`. Each detector brings its own keys and words. */

const shape: AssumeShape = Object.assign({}, ...POWER_SIGNAL_NAMES.map((name) => detectorOf(name).assume.shape));

export const assumeSchema = z.strictObject(shape);

export type PowerAssume = z.infer<typeof assumeSchema>;

const WORDS = POWER_SIGNAL_NAMES.flatMap((name) => detectorOf(name).assume.words);

/** Every word of `--assume`, as the help shows them. */
export const ASSUME_WORDS: readonly string[] = WORDS.map((word) => word.help);

/** `battery,40`, `ac`, `battery,15,lid-closed,low-power,keep-awake=Amphetamine,adapter=30`: the CLI form. */
export function parseAssume(text: string): { ok: true; assume: PowerAssume } | { ok: false; message: string } {
    const assume: Record<string, unknown> = {};
    for (const part of text
        .split(",")
        .map((piece) => piece.trim())
        .filter((piece) => piece.length > 0)) {
        const equals = part.indexOf("=");
        const word = equals === -1 ? part : part.slice(0, equals);
        const value = equals === -1 ? undefined : part.slice(equals + 1);
        const given = WORDS.map((candidate) => candidate.parse(word, value)).find((keys) => keys !== null);
        if (!given) {
            return { ok: false, message: `unknown assumption "${part}" (${ASSUME_WORDS.join(", ")})` };
        }

        Object.assign(assume, given);
    }

    const parsed = assumeSchema.safeParse(assume);
    if (!parsed.success) {
        return { ok: false, message: parsed.error.issues.map((issue) => issue.message).join("; ") };
    }

    return { ok: true, assume: parsed.data };
}

/** A real reading with the assumed values laid over it; an assumed signal never fails. */
export function assumeSnapshot(input: { base: PowerSnapshot | null; assume: PowerAssume; now: number }): PowerSnapshot {
    const signals: PowerSignalReads = { ...input.base?.signals };
    for (const name of POWER_SIGNAL_NAMES) {
        layOver({ name, assume: input.assume, base: input.base, signals });
    }

    return { at: input.now, signals };
}

function layOver<K extends PowerSignalName>(input: {
    name: K;
    assume: PowerAssume;
    base: PowerSnapshot | null;
    signals: { [P in K]?: SignalRead<PowerSignals[P]> };
}): void {
    const real = input.base ? signalValue(input.base, input.name) : null;
    const value = detectorOf(input.name).assume.lay(input.assume, real);
    if (value !== null) {
        input.signals[input.name] = { ok: true, value };
    }
}
