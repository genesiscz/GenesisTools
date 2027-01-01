import { eventsOf, highestIn, meanIn, scoreOfZ, zAboveUsual } from "./series";
import { type Column, STEP_SEC, type Tracks } from "./tracks";

/** How far the voice stands above this streamer's own usual, in robust units, where somebody speaks; NaN elsewhere. */
export interface VoiceUsual {
    /** The level. A limiter of the stream holds it down, so the next two say more about a shout. */
    loud: Float64Array;
    /** How bright the voice sounds. Effort makes a voice brighter, and no limiter takes that away. */
    bright: Float64Array;
    /** The pitch, in half tones. */
    pitch: Float64Array;
    /** Syllables a second. */
    pace: Float64Array;
    /** What usual means here, in dB. */
    usualDb: number;
}

const SPEAKS = { speech: 0.3, voiced: 0.45 };
/** An hour with a loud game around it is compared with itself for the most part. */
const AROUND_SEC = 1800;
const PACE_STEPS = 10;

const halfTones = (hz: number) => 12 * Math.log2(hz / 100);
const known = new WeakMap<Tracks, VoiceUsual>();

function masked(values: Float64Array, mask: (i: number) => boolean, convert = (value: number) => value): Float64Array {
    return values.map((value, i) => (mask(i) ? convert(value) : Number.NaN));
}

export function voiceUsual(tracks: Tracks): VoiceUsual {
    const saved = known.get(tracks);

    if (saved) {
        return saved;
    }

    const speech = tracks.column("speech");
    const voiced = tracks.column("voiced");
    const human = (["laughter", "shouting", "scream", "crying"] as const).map((name) => tracks.column(name));
    const speaks = (i: number) =>
        voiced[i] >= SPEAKS.voiced &&
        (speech[i] >= SPEAKS.speech || human.some((column) => column[i] >= SPEAKS.speech));
    const syllables = tracks.column("syllables");
    const pace = new Float64Array(tracks.length).fill(Number.NaN);

    for (let i = PACE_STEPS; i < tracks.length; i++) {
        let sum = 0;
        let spoken = 0;

        for (let j = i - PACE_STEPS + 1; j <= i; j++) {
            sum += syllables[j] || 0;
            spoken += speech[j] >= 0.6 ? 1 : 0;
        }

        pace[i] = spoken >= PACE_STEPS * 0.8 ? sum / (PACE_STEPS * STEP_SEC) : Number.NaN;
    }

    const z = (values: Float64Array, floor: number) =>
        zAboveUsual(values, { floor, aroundSec: AROUND_SEC, stepSec: STEP_SEC });
    const db = masked(tracks.column("db"), speaks);
    const levels = [...db].filter((value) => !Number.isNaN(value)).sort((a, b) => a - b);
    const usual: VoiceUsual = {
        loud: z(db, 2.5),
        bright: z(
            masked(tracks.column("bright"), speaks, (hz) => halfTones(hz)),
            2
        ),
        pitch: z(masked(tracks.column("pitch"), speaks, halfTones), 1.5),
        pace: z(pace, 0.5),
        usualDb: levels[Math.floor(levels.length / 2)] ?? Number.NaN,
    };
    known.set(tracks, usual);
    return usual;
}

export interface HeardEvent {
    from: number;
    to: number;
    peak: number;
    /** The highest confidence of the classifier, 0..1. */
    top: number;
    lengthSec: number;
}

/** One laugh is one event: it opens where the classifier is sure and holds while it still leans to it, over a breath. */
export function heard(
    tracks: Tracks,
    column: Column,
    { open = 0.3, keep = 0.2, gapSec = 0.5, leastSec = 0.5 } = {}
): HeardEvent[] {
    return eventsOf(tracks.column(column), {
        open,
        keep,
        gap: Math.round(gapSec / STEP_SEC),
        least: Math.max(1, Math.round(leastSec / STEP_SEC)),
    }).map((event) => ({ ...event, lengthSec: (event.to - event.from) * STEP_SEC }));
}

/** How far above his usual the voice gets in an event, as the score of each measure. */
export function effortIn(
    tracks: Tracks,
    from: number,
    to: number
): { loud: number; bright: number; pitch: number; db: number | null } {
    const usual = voiceUsual(tracks);
    const score = (values: Float64Array) => scoreOfZ(highestIn(values, from, to) ?? 0);
    const level = highestIn(tracks.column("db"), from, to);
    return {
        loud: score(usual.loud),
        bright: score(usual.bright),
        pitch: score(usual.pitch),
        db: level === null || Number.isNaN(usual.usualDb) ? null : Math.round(level - usual.usualDb),
    };
}

export { meanIn };
