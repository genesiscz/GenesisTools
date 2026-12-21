import type { Bus, Device, Effects, Lane, Note, Source, Trim } from "./types";

/** The sound and the mix of one part of a score written in code. */
export interface PartSetup {
    source: Source;
    pan?: number;
    chain?: Device[];
    /** The level of the stem after its chain. With one, `effects.gain` is not needed. */
    trim?: Trim;
    bus?: Bus["name"];
    effects?: Effects;
    lanes?: Lane[];
}

/** How hard each character of a pattern string is played. */
const HITS: Record<string, number> = { X: 1, x: 0.8, o: 0.45 };

/** A grid of sixteenth steps for a score written in code: sixteen steps make one bar. */
export function grid<Name extends string>(bpm: number, names: readonly Name[]) {
    const step = 60 / bpm / 4;
    const bar = step * 16;
    const notes = Object.fromEntries(names.map((name) => [name, [] as Note[]])) as Record<Name, Note[]>;

    const put = (part: Name, bars: number, start: number, steps: number, midi: number, velocity: number) => {
        notes[part].push({
            at: bars * bar + start * step,
            duration: steps * step,
            midi,
            velocity: Math.max(1, Math.min(127, Math.round(velocity))),
        });
    };

    return {
        step,
        bar,
        notes,
        /** Seconds at the start of a bar. */
        at: (bars: number) => bars * bar,
        /** One note: `step` and `steps` are sixteenths and may be fractions. */
        put,
        /** A bar written as text, one character per sixteenth: X loud, x normal, o soft, a dot is a rest. */
        pattern(
            part: Name,
            bars: number,
            line: string,
            options: { midi?: number; steps?: number; velocity?: number } = {}
        ) {
            [...line].forEach((character, start) => {
                const force = HITS[character];

                if (force !== undefined) {
                    put(part, bars, start, options.steps ?? 1, options.midi ?? 60, force * (options.velocity ?? 124));
                }
            });
        },
        /** The parts as `scoreSchema` reads them, in the order of the names. A part with no notes is left out. */
        parts: (setup: Record<Name, PartSetup>) =>
            names
                .filter((name) => notes[name].length > 0)
                .map((name) => {
                    const { pan, ...rest } = setup[name];
                    return { name, volume: 127, notes: notes[name], ...(pan === undefined ? {} : { pan }), ...rest };
                }),
    };
}
