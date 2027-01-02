import type { Channel, Clock } from "@genesiscz/utils/video/measure/channel";
import { nativeReady, type SoundsLine, senseNative } from "./native";
import type { Sensor } from "./types";

export function channelsOfSounds(line: SoundsLine | null): Channel[] {
    if (!line) {
        throw new Error("the sound is shorter than one window of the classifier");
    }

    const { fromSec, stepSec, windowSec, laugh, music } = line;
    const clock: Clock = { kind: "steps", fromSec, stepSec, count: laugh.length, windowSec };
    return [
        { name: "sound.laugh", of: "sound", clock, values: Float64Array.from(laugh), noise: 0.01 },
        { name: "sound.music", of: "sound", clock, values: Float64Array.from(music), noise: 0.01 },
    ];
}

/** Laughter and music, as Apple's classifier hears them: the same reader as in the scan of Clips. */
export const heardSensor: Sensor = {
    id: "heard",
    version: 1,
    key: () => "",
    guess: { workPerMinute: 2 },
    ready: async () => nativeReady(),
    async run({ movie, ask: { range }, maxLoad, signal, sense = senseNative }) {
        const { sounds } = await sense({ movie, pass: "sounds", range, maxLoad, signal });
        return { clock: null, channels: channelsOfSounds(sounds) };
    },
};
