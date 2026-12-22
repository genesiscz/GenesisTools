import { logger } from "@genesiscz/utils/logger";
import { peakOf } from "./devices";
import { RATE, type Stereo, stereo } from "./dsp";
import { MIDI_PARTS } from "./midi";
import { defaultThreads, StemPool } from "./pool";
import { musicCheckpoint } from "./process";
import { room } from "./space";
import type { StemContext } from "./stem";
import type { Effects, Score } from "./types";

export { playSample, readFloat, resolvePatch, writeFloatWav } from "./stem";

/** A score that only names SoundFont programs renders in one FluidSynth pass. Anything else is mixed from stems. */
export function needsStems(score: Score): boolean {
    return (
        score.room !== undefined ||
        score.buses !== undefined ||
        (score.master?.chain?.length ?? 0) > 0 ||
        score.parts.length > MIDI_PARTS ||
        score.parts.some(
            (part) =>
                part.source.kind !== "soundfont" ||
                part.effects !== undefined ||
                part.chain !== undefined ||
                part.trim !== undefined ||
                (part.lanes?.length ?? 0) > 0
        )
    );
}

function add(into: Stereo, from: Stereo, level = 1): void {
    for (let n = 0; n < into.left.length; n++) {
        into.left[n] += from.left[n] * level;
        into.right[n] += from.right[n] * level;
    }
}

/** Under this much audio the threads cost more to start than they save. */
const THREADED_SECONDS = 20;

/**
 * Every part as its own stem through its devices and its strip, into its bus or the mix, with the shared room. The
 * stems render on several threads, and are added in the order of the score, so the sum is the same on any machine.
 */
export async function mixScore(options: {
    score: Score;
    folder: string;
    soundfont: string;
    threads?: number;
    /** Hears each stem as it goes into the mix: a part that has no bus, a part on its way to one, and a bus. */
    onStem?: (stem: { name: string; kind: "part" | "bus"; bus?: string; buffer: Stereo }) => Promise<void>;
}): Promise<Stereo> {
    const { score, folder, soundfont } = options;
    const samples = Math.round(score.seconds * RATE);
    const mix = stereo(samples);
    const send = score.room ? stereo(samples) : undefined;
    const buses = new Map((score.buses ?? []).map((bus) => [bus.name, { bus, buffer: stereo(samples) }]));
    // Two parts may share a name: a duck by that name hears the notes of both.
    const starts = new Map<string, number[]>();

    for (const part of score.parts) {
        const times = starts.get(part.name) ?? [];
        times.push(...part.notes.map((note) => note.at));
        starts.set(part.name, times);
    }

    const triggers = (effects?: Effects) =>
        Object.fromEntries((effects?.duck?.by ?? []).map((name) => [name, starts.get(name) ?? []]));
    const { key, title, bpm, seconds, end } = score;
    const context: StemContext = { score: { key, title, bpm, seconds, end }, folder, soundfont, samples, triggers: {} };
    const worthIt = score.parts.length > 2 && seconds > THREADED_SECONDS;
    const threads = options.threads ?? (worthIt ? defaultThreads() : 1);
    const pool = new StemPool(threads);

    try {
        const pending = new Map<number, Promise<Stereo>>();
        let started = 0;

        for (const [index, part] of score.parts.entries()) {
            // Stay a few stems ahead and no more: each one waits in memory until its turn in the sum.
            while (started < score.parts.length && started < index + threads + 1 && (threads > 1 || started <= index)) {
                const ahead = score.parts[started];
                const stem = pool.run({
                    kind: "part",
                    part: ahead,
                    index: started,
                    context,
                    triggers: triggers(ahead.effects),
                });
                // The loop below awaits it. Until then a failure must not count as unhandled.
                stem.catch(() => undefined);
                pending.set(started++, stem);
            }

            const buffer = await pending.get(index);
            pending.delete(index);

            if (!buffer) {
                throw new Error(`Part ${part.name} rendered nothing`);
            }

            add((part.bus ? buses.get(part.bus)?.buffer : undefined) ?? mix, buffer);
            await options.onStem?.({ name: part.name, kind: "part", bus: part.bus, buffer });

            if (send && part.effects?.reverb) {
                add(send, buffer, part.effects.reverb);
            }

            logger.debug(
                {
                    part: part.name,
                    source: part.source.kind,
                    notes: part.notes.length,
                    peakDb: 20 * Math.log10(peakOf(buffer) || 1e-9),
                },
                "music stem rendered"
            );
        }

        const summed = [...buses.values()].map(({ bus, buffer }) => {
            const done = pool.run({ kind: "bus", bus, buffer, triggers: triggers(bus.effects) });
            done.catch(() => undefined);
            return { bus, done };
        });

        for (const { bus, done } of summed) {
            const buffer = await done;
            add(mix, buffer);
            await options.onStem?.({ name: bus.name, kind: "bus", buffer });

            if (send && bus.effects?.reverb) {
                add(send, buffer, bus.effects.reverb);
            }
        }
    } finally {
        pool.close();
    }

    if (score.room && send) {
        await musicCheckpoint();
        add(mix, await room(send, score.room));
    }

    return mix;
}
