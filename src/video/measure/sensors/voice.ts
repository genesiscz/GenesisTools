import { type Channel, type Clock, noiseOf } from "@genesiscz/utils/video/measure/channel";
import { onlyVoiced } from "@genesiscz/utils/video/measure/voiced";
import { nativeReady, senseNative, type VoiceLine } from "./native";
import type { Sensor } from "./types";

/** The smallest steps that the reader can tell apart. */
const STEP = { db: 0.1, hz: 1 } as const;

export function channelsOfVoice(lines: readonly VoiceLine[]): Channel[] {
    const [first] = lines;

    if (!first) {
        throw new Error("the movie has no sound that could be read");
    }

    const { fromSec, stepSec, windowSec } = first;
    const join = (read: (line: VoiceLine) => readonly (number | null)[]) =>
        Float64Array.from(lines.flatMap(read), (value) => value ?? Number.NaN);
    const level = join((line) => line.level);
    const pitch = join((line) => line.pitch);
    const sure = join((line) => line.sure);
    const clock: Clock = { kind: "steps", fromSec, stepSec, count: level.length, windowSec };
    const sound = { of: "sound", clock } as const;
    const heard: Channel = { ...sound, name: "voice.pitch", values: pitch, noise: 0 };
    const levels: Channel = { ...sound, name: "sound.level", values: level, noise: noiseOf(level, STEP.db) };
    const sureness: Channel = { ...sound, name: "voice.sure", values: sure, noise: 0.01 };
    const voiced = onlyVoiced({ pitch: heard, sure: sureness, level: levels });
    return [levels, { ...voiced, noise: noiseOf(voiced.values, STEP.hz) }, sureness];
}

export const voiceSensor: Sensor = {
    id: "voice",
    version: 2,
    key: () => "",
    guess: { workPerMinute: 4 },
    ready: async () => nativeReady(),
    async run({ movie, ask: { range }, maxLoad, signal, sense = senseNative }) {
        const { voice } = await sense({ movie, pass: "voice", range, maxLoad, signal });
        return { clock: null, channels: channelsOfVoice(voice) };
    },
};
