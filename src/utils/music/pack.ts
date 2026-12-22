import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { GROOVE_NAMES, grooveBars, KIT_NAMES, recordBreak } from "./breakbeat";
import { applyTrim, peakOf } from "./devices";
import { DRUM_NAMES, strike } from "./drums";
import { random, type Stereo } from "./dsp";
import { musicCheckpoint, publishAudio } from "./process";
import { writeFloatWav } from "./stem";
import { sourceSchema } from "./types";

/** How hard each take of a drum is hit, soft to loud. */
const TAKES = [0.35, 0.7, 1, 1];

function trimTail(sound: Stereo): Stereo {
    const floor = peakOf(sound) * 0.001;
    let end = sound.left.length;

    while (end > 1 && Math.abs(sound.left[end - 1]) < floor && Math.abs(sound.right[end - 1]) < floor) {
        end--;
    }

    return { left: sound.left.slice(0, end), right: sound.right.slice(0, end) };
}

/**
 * Write the drums and breaks as audio files, for a sampler or a DAW. Nobody recorded them, so there is no licence to
 * clear. Another seed is another drummer.
 */
export async function exportSamplePack(options: {
    folder: string;
    seed?: number;
    bpm?: number;
    overwrite?: boolean;
}): Promise<{ folder: string; files: string[] }> {
    const folder = resolve(options.folder);
    const seed = options.seed ?? 1;
    const bpm = options.bpm ?? 174;
    const files: string[] = [];
    // Read first: a tempo or a seed that a break refuses must fail before the first file is written.
    const breaks = GROOVE_NAMES.flatMap((groove) =>
        KIT_NAMES.map((kit) => ({
            name: `breaks/${groove}-${kit}-${bpm}bpm.wav`,
            source: sourceSchema.parse({ kind: "break", groove, kit, bpm, take: seed }),
        }))
    );
    const save = async (name: string, sound: Stereo) => {
        await musicCheckpoint();
        applyTrim(sound, { peak: -1 });
        await publishAudio({
            output: join(folder, name),
            overwrite: options.overwrite,
            prepare: (temporary) => writeFloatWav(temporary, sound),
        });
        files.push(name);
    };
    await Promise.all(["drums", "breaks"].map((part) => mkdir(join(folder, part), { recursive: true })));

    for (const [index, voice] of DRUM_NAMES.entries()) {
        for (const [take, velocity] of TAKES.entries()) {
            const rand = random(seed * 7919 + index * 104729 + take);
            await save(`drums/${voice}-${take + 1}.wav`, trimTail(strike(voice, { velocity, rand })));
        }
    }

    for (const { name, source } of breaks) {
        if (source.kind === "break") {
            await save(name, await recordBreak(source));
        }
    }

    return { folder, files };
}

/** Names a `drum` and a `break` source can use. */
export function drumCatalog() {
    return {
        voices: DRUM_NAMES,
        grooves: Object.fromEntries(GROOVE_NAMES.map((groove) => [groove, grooveBars(groove)])),
        kits: KIT_NAMES,
    };
}
