import { usualAndSpread } from "@genesiscz/utils/stats/robust";

/** The programs that read a movie. Each one writes channels, words or turns, and no reading. */
export type SensorId = "voice" | "face" | "points" | "words" | "turns" | "heard";

export interface Span {
    fromSec: number;
    toSec: number;
}

/** All times are seconds of the movie's own clock, never "from the first frame" and never an index through a rate. */
export type Clock =
    | {
          kind: "steps";
          fromSec: number;
          stepSec: number;
          count: number;
          /** Each value stands for this much around its time. */
          windowSec: number;
      }
    | {
          kind: "frames";
          atSec: Float64Array;
          /** 1: the frame looks like the one before, so it tells nothing new. */
          isRepeat: Uint8Array;
          /** From one cut to the next. Another camera gives another angle, so a picture is compared inside one shot. */
          shots: readonly Span[];
      };

export type Subject = "picture" | "sound" | `speaker:${string}` | `face:${number}` | `thing:${string}`;

export const CHANNELS = {
    "sound.level": { say: "level of the sound", unit: "dBFS", sensor: "voice" },
    "voice.pitch": { say: "pitch", unit: "Hz", sensor: "voice" },
    "voice.sure": { say: "sureness of the pitch", unit: "0..1", sensor: "voice" },
    "sound.laugh": { say: "score for laughter", unit: "0..1", sensor: "heard" },
    "sound.music": { say: "score for music", unit: "0..1", sensor: "heard" },
    "face.tilt": { say: "tilt of the head", unit: "deg", sensor: "face" },
    "face.yaw": { say: "turn of the head", unit: "deg", sensor: "face" },
    "face.lids": { say: "opening of the eyes", unit: "height/width", sensor: "face" },
    "face.mouth": { say: "opening of the mouth", unit: "height/width", sensor: "face" },
    "face.width": { say: "width of the face", unit: "px", sensor: "face" },
    "eye.left.x": { say: "place of the left eye in the picture", unit: "0..1", sensor: "face" },
    "eye.left.y": { say: "place of the left eye in the picture", unit: "0..1", sensor: "face" },
    "eye.right.x": { say: "place of the right eye in the picture", unit: "0..1", sensor: "face" },
    "eye.right.y": { say: "place of the right eye in the picture", unit: "0..1", sensor: "face" },
    "point.x": { say: "place of the point", unit: "px", sensor: "points" },
    "point.y": { say: "place of the point", unit: "px", sensor: "points" },
    "point.match": { say: "match of the point", unit: "0..1", sensor: "points" },
    "thing.height": { say: "height of the thing", unit: "m", sensor: "points" },
} as const satisfies Record<string, { say: string; unit: string; sensor: SensorId }>;

export type ChannelName = keyof typeof CHANNELS;

/** One number over time. NaN: nobody could read it there, which is not zero. */
export interface Channel {
    name: ChannelName;
    of: Subject;
    clock: Clock;
    values: Float64Array;
    /** How much one value can be wrong, from the smallest step and from the jitter between neighbours. */
    noise: number;
}

export function timeAt(clock: Clock, index: number): number {
    return clock.kind === "steps" ? clock.fromSec + index * clock.stepSec : clock.atSec[index];
}

/** The index of the first value at or after a time; the count when there is none. */
export function indexAt(clock: Clock, sec: number): number {
    if (clock.kind === "steps") {
        // A time that was made by this clock comes back as its own index, in spite of the last bits of the division.
        return Math.min(clock.count, Math.max(0, Math.ceil((sec - clock.fromSec) / clock.stepSec - 1e-6)));
    }

    let low = 0;
    let high = clock.atSec.length;

    while (low < high) {
        const middle = (low + high) >> 1;

        if (clock.atSec[middle] < sec) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    return low;
}

/** The indexes of a span, the last one not included. */
export function indexesOf(clock: Clock, span: Span): { from: number; to: number } {
    const from = indexAt(clock, span.fromSec);
    return { from, to: Math.max(from, indexAt(clock, span.toSec)) };
}

/** Distinct frames a second, which is the rate that counts: 24 pictures in a file of 60 are 24. Null for sound. */
export function realRate(clock: Clock, span?: Span): number | null {
    if (clock.kind === "steps") {
        return null;
    }

    const { from, to } = span ? indexesOf(clock, span) : { from: 0, to: clock.atSec.length };
    const times: number[] = [];

    for (let i = from; i < to; i++) {
        if (i === from || clock.isRepeat[i] === 0) {
            times.push(clock.atSec[i]);
        }
    }

    const lasts = (times.at(-1) ?? 0) - (times[0] ?? 0);
    return lasts > 0 ? (times.length - 1) / lasts : 0;
}

/** The jitter between neighbours as the spread of one value, and never less than the smallest step that can be told. */
export function noiseOf(values: ArrayLike<number>, step: number): number {
    const jumps: number[] = [];

    for (let i = 1; i < values.length; i++) {
        const jump = values[i] - values[i - 1];

        if (!Number.isNaN(jump)) {
            jumps.push(jump);
        }
    }

    return Math.max(step, usualAndSpread(jumps).spread / Math.SQRT2);
}

/** The jitter of something that moves: a steady pace and a steady pull are in no third difference of its places. */
export function jitterOf(places: ArrayLike<number>, step: number): number {
    const thirds: number[] = [];

    for (let i = 3; i < places.length; i++) {
        const third = places[i] - 3 * places[i - 1] + 3 * places[i - 2] - places[i - 3];

        if (!Number.isNaN(third)) {
            thirds.push(third);
        }
    }

    // The squares of 1, 3, 3 and 1 add up to 20.
    return Math.max(step, usualAndSpread(thirds).spread / Math.sqrt(20));
}

/** The same channel, read only inside these spans. */
export function onlyIn(channel: Channel, spans: readonly Span[], of: Subject): Channel {
    const values = new Float64Array(channel.values.length).fill(Number.NaN);

    for (const span of spans) {
        const { from, to } = indexesOf(channel.clock, span);
        values.set(channel.values.subarray(from, to), from);
    }

    return { ...channel, of, values };
}
