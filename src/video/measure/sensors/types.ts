import type { Channel, Clock, SensorId, Span } from "@genesiscz/utils/video/measure/channel";
import type { SaidWord, Turn } from "@genesiscz/utils/video/measure/detector";
import type { Sense } from "./native";

export interface FollowedPoint {
    name: string;
    x: number;
    y: number;
    atSec: number;
    /** A point of the background: it tells how the camera moved. */
    still: boolean;
}

export interface SensorAsk {
    range: Span;
    points: readonly FollowedPoint[];
    /** Where the background stands still, in pixels: x, y, width, height; null: in all of the picture. */
    area: readonly [number, number, number, number] | null;
    /** null: nobody said how many people speak. */
    speakers: number | null;
    /** The transcript that `words` reads. */
    wordsFile: string | null;
}

export type Ready = { ready: true } | { ready: false; because: string; command: string };

export interface SensorInput {
    movie: string;
    ask: SensorAsk;
}

export interface Sensed {
    clock: Clock | null;
    channels: readonly Channel[];
    words?: readonly SaidWord[];
    turns?: readonly Turn[];
    outlines?: string;
}

/** What a person reads while it runs. */
export const SENSOR_WORK: Record<SensorId, string> = {
    voice: "Reading the voice",
    face: "Watching the faces",
    points: "Following the points",
    words: "Reading the words",
    turns: "Finding who speaks when",
    heard: "Listening for laughter",
};

export interface Sensor {
    id: SensorId;
    version: number;
    /** What it reads of the ask; the rest does not make the saved file old. */
    key(ask: SensorAsk): string;
    /** Seconds of work for a minute of movie, until this Mac measured it. */
    guess: { workPerMinute: number };
    ready(input: SensorInput): Promise<Ready>;
    /** sense: how a native pass is asked; absent: each one in a process of its own. */
    run(input: SensorInput & { maxLoad: number; signal?: AbortSignal; sense?: Sense }): Promise<Sensed>;
}
