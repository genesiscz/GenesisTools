import { median, percentile } from "@genesiscz/utils/math";
import { type Channel, type Span, timeAt } from "./channel";
import type { Missing, Turn } from "./detector";
import { type Cause, type ErrorBar, errorOf, type Outcome } from "./reading";

/** Where silence starts, as a share of the way from the quiet floor of this recording to its usual speech. */
export const QUIET = {
    floorPercentile: 0.05,
    lineShare: 0.4,
    leastRangeDb: 15,
    voiceDb: 6,
    mostSlow: 0.5,
    mostEchoSec: 1,
} as const;
type Quiet = typeof QUIET;

export const sayQuiet = (own: Quiet): string =>
    `the level is under a line ${Math.round(100 * own.lineShare)}% of the way from the quiet floor of this recording (its lowest ${Math.round(100 * own.floorPercentile)}%) to the usual level of its speech; with less than ${own.leastRangeDb} dB between the two nothing is read; a sound outside the words that stays ${own.voiceDb} dB under usual speech is no voice, and a louder one that is still under usual speech leaves the edge open; a room that gives echoes is measured and taken out, up to ${own.mostEchoSec} s`;

/**
 * One value of the level covers a window, and it is over the line as soon as a small share of the window is loud. So the
 * windows alone make each silence shorter by almost a whole window, which is why an edge is computed and not read off.
 */
const EDGE = {
    /** Somebody is as loud beside an edge as the loudest window this near to it. */
    besideSec: 0.1,
    /** A voice does not stop at once. */
    softSec: 0.01,
} as const;

/** A room dies at one rate, in dB a second. When the voice stops, the level first drops to the one of the echoes. */
const ROOM = {
    /** The rate is read from this far over the line, and down to as far under it, where no voice is left. */
    overDb: 10,
    /** The quiet sound of the recording itself adds to an echo that is nearer to it than this. */
    overFloorDb: 8,
    /** An end that is as fast as this is the one of a voice, and the windows cannot show a faster one. */
    fastestSec: 0.2,
    leastEnds: 5,
    /** How far a level may lie under the line of the fall and still belong to it. */
    unevenDb: 4,
    dipSec: 0.1,
    /** How far the echoes together lie under the voice: more beside the microphone, and less far away from it. */
    dropDb: 4,
    dropErrorDb: 10,
} as const;

/**
 * Words end softly, in an "s" or a breath. Noise and echoes cover that, and then the silence looks longer than it is: 19 of 20
 * silences of 10 people in a studio by no more than this (set "larynx", the tune half). It starts when the line of silence
 * lies "fromDb" under the speech, and is whole at "wholeDb".
 */
const SOFT = { fromDb: 26, wholeDb: 13, endSec: [0.05, 0.25], startSec: [0.03, 0.12] } as const;
/** A silence that can be shorter than this may be no silence at all. */
const SURE_SEC = 0.05;

/** What an echo needs to fall by 60 dB, as builders say it. */
const echoSec = (dbPerSec: number): number => 60 / dbPerSec;

/** A stretch without a voice. read: the level was seen to fall into it and to rise out of it. */
export interface Silence extends Span {
    read: boolean;
    /** How long a sound that is no voice lies at its two edges: somebody far away, a door, a fan. */
    slowSec: number;
    error: ErrorBar;
}

/** The length of a silence, when its edges say enough about it. */
export function lengthOutcome({ fromSec, toSec, read, slowSec, error }: Silence, { mostSlow }: Quiet): Outcome {
    if (!read) {
        return { state: "inconclusive", because: "the level was not read at an edge of this silence" };
    }

    if ("minus" in error && toSec - fromSec - error.minus < SURE_SEC) {
        return { state: "inconclusive", because: "with this noise so short a silence can be the soft end of a word" };
    }

    return slowSec > mostSlow * (toSec - fromSec)
        ? {
              state: "inconclusive",
              because: `a sound that is no word lies at its edges for ${slowSec.toFixed(1)} s, such as other people or a door`,
          }
        : { state: "measured", value: toSec - fromSec, error };
}

interface Lines {
    /** Under this it is silent. */
    line: number;
    /** A sound over this is a voice at the microphone, and one under it is the room, an echo or somebody far away. */
    voice: number;
    /** A sound without a word ends a silence for certain when it is as loud as this. Under it, it can be somebody else. */
    sure: number;
    /** Down to here a fall is the one of the room. */
    deep: number;
    /** How much of the soft ends of words lies under the line, 0..1. */
    hidden: number;
}

function linesOf({ clock, values }: Channel, turns: readonly Turn[], own: Quiet): Lines | Missing {
    const all: number[] = [];
    const speech: number[] = [];

    for (const [i, value] of values.entries()) {
        if (Number.isNaN(value)) {
            continue;
        }

        all.push(value);
        const at = timeAt(clock, i);

        if (turns.some(({ fromSec, toSec }) => at >= fromSec && at < toSec)) {
            speech.push(value);
        }
    }

    const floor = percentile(all, own.floorPercentile);
    const usual = percentile(speech, 0.5);

    if (floor === undefined || usual === undefined) {
        return { missing: "the level was not read while somebody speaks" };
    }

    if (usual - floor < own.leastRangeDb) {
        return {
            missing: `the room is too loud to tell silence: speech is ${Math.round(usual - floor)} dB over the floor, ${own.leastRangeDb} are needed`,
        };
    }

    const line = floor + own.lineShare * (usual - floor);
    const hidden = (SOFT.fromDb - (usual - line)) / (SOFT.fromDb - SOFT.wholeDb);
    return {
        line,
        voice: Math.max(line, usual - own.voiceDb),
        sure: Math.max(line, usual),
        deep: Math.min(line, Math.max(line - ROOM.overDb, floor + ROOM.overFloorDb)),
        hidden: Math.min(1, Math.max(0, hidden)),
    };
}

/** Values first..last under the line. */
interface Run {
    from: number;
    to: number;
}

/** The stretches under the line. Two are one when the sound between them is too quiet for a voice and no word is in it. */
function runsOf({ clock, values }: Channel, { line, voice }: Lines, words: readonly Span[]): Run[] {
    const runs: Run[] = [];
    const isNoVoice = (from: number, to: number): boolean => {
        const [fromSec, toSec] = [timeAt(clock, from), timeAt(clock, to)];
        return (
            values.subarray(from, to).every((db) => db < voice) &&
            !words.some((word) => Math.min(word.toSec, toSec) - Math.max(word.fromSec, fromSec) > EDGE.besideSec)
        );
    };

    for (const [i, value] of values.entries()) {
        if (!(value < line)) {
            continue;
        }

        const last = runs.at(-1);

        if (last && (last.to === i || isNoVoice(last.to, i))) {
            last.to = i + 1;
        } else {
            runs.push({ from: i, to: i + 1 });
        }
    }

    return runs;
}

/** How fast the sound dies after the words of this recording, in dB a second; null when no echo is heard. */
function roomOf(
    { values }: Channel,
    { line, voice, deep }: Lines,
    runs: readonly Run[],
    stepSec: number
): number | null {
    const high = Math.min(line + ROOM.overDb, voice);
    /** Where the level went under a limit for the last time before this value, in steps. */
    const crossing = (limit: number, before: number): number | null => {
        const last = values.subarray(0, before).findLastIndex((db) => db >= limit);
        return last < 0 || Number.isNaN(values[last + 1])
            ? null
            : last + (values[last] - limit) / (values[last] - values[last + 1]);
    };
    const rateTo = (low: number): number | null => {
        const falls = runs.flatMap(({ from, to }) => {
            const under = values.subarray(from, to).findIndex((db) => db < low);
            const [start, end] = [crossing(high, from), under < 0 ? null : crossing(low, from + under)];
            return start === null || end === null ? [] : [(end - start) * stepSec];
        });
        const fallSec = median(falls);
        return fallSec === undefined || falls.length < ROOM.leastEnds ? null : (high - low) / Math.max(fallSec, 1e-6);
    };
    // Words end softly far under the line, also in a dry studio. So the part over it says whether there is a room at all.
    const over = rateTo(line);
    return over === null || echoSec(over) <= ROOM.fastestSec ? null : (rateTo(deep) ?? over);
}

export function silencesOf(
    level: Channel,
    { turns, words = turns }: { turns: readonly Turn[]; words?: readonly Span[] },
    own: Quiet
): Silence[] | Missing {
    const { clock, values } = level;

    if (clock.kind !== "steps") {
        return { missing: "the level of the sound has no even steps" };
    }

    const lines = linesOf(level, turns, own);

    if ("missing" in lines) {
        return lines;
    }

    const { line, sure } = lines;
    const { stepSec, windowSec } = clock;
    const runs = runsOf(level, lines, words);
    const room = roomOf(level, lines, runs, stepSec);

    if (room !== null && echoSec(room) > own.mostEchoSec) {
        return {
            missing: `the room echoes for ${echoSec(room).toFixed(1)} s, so nobody can tell where a word ends; ${own.mostEchoSec} s is the most`,
        };
    }

    const hidden = room === null ? lines.hidden : 1;
    const soft = ([least, most]: readonly [number, number]): number =>
        hidden === 0 ? 0 : least + hidden * (most - least);
    const near = Math.ceil(EDGE.besideSec / stepSec);
    /** How many seconds of a window on the line are loud, when these values stand beside it: power adds up over a window. */
    const loudSec = (first: number, last: number): number => {
        const beside = values.slice(Math.max(0, first), last + 1).filter((db) => !Number.isNaN(db));
        return Math.min(windowSec / 2, windowSec * 10 ** ((line - Math.max(line, ...beside)) / 10));
    };
    /** Half a step, because the sound stops somewhere between two windows; the loud part can be twice as long. */
    const edgeError = (loud: number): number => stepSec / 2 + loud + EDGE.softSec;
    // The last window over the line ends just after the sound began to fill it, and the first one starts so.
    const reach = (windowSec + stepSec) / 2;
    /** The first value of the fall that ends here: before it the voice is quieter than an echo that falls at this rate. */
    const fallStart = (from: number): number => {
        let start = from - 1;

        // An echo dips for a moment where its sounds cancel each other.
        for (let i = start; room !== null && i >= 0 && start - i <= ROOM.dipSec / stepSec; i--) {
            if (values[i] >= line + room * (from - 1 - i) * stepSec - ROOM.unevenDb) {
                start = i;
            }
        }

        return start;
    };

    return runs.map(({ from, to }): Silence => {
        const before = loudSec(from - near, from - 1);
        const after = loudSec(to, to + near - 1);
        const start = fallStart(from);
        const edgeAt = timeAt(clock, from) - (from > 0 ? reach - before : 0);
        const fromSec =
            room === null || from === 0
                ? edgeAt
                : Math.min(edgeAt, timeAt(clock, start) + (ROOM.unevenDb + ROOM.dropDb) / room);
        const toSec = timeAt(clock, to) + (to < values.length ? reach - stepSec - after : 0);
        // Somebody who speaks softly is no echo: what lies inside a word is a voice.
        const [low, high] = [timeAt(clock, start), timeAt(clock, to)];
        const lastEnd = words.reduce((end, word) => (word.fromSec < low ? Math.max(end, word.toSec) : end), 0);
        const nextStart = words.reduce(
            (next, word) => (word.toSec > high ? Math.min(next, word.fromSec) : next),
            Number.POSITIVE_INFINITY
        );
        const fell = values.subarray(0, start + 1).findLastIndex((db) => db >= sure);
        const rose = values.subarray(to).findIndex((db) => db >= sure);
        const fallSec = fell < 0 ? 0 : Math.max(0, Math.max(low, fromSec) - Math.max(lastEnd, timeAt(clock, fell)));
        const riseSec = rose < 0 ? 0 : Math.max(0, Math.min(nextStart, timeAt(clock, to + rose)) - high);
        const others: Cause[] = [
            { from: "soft ends of words under the noise", size: soft(SOFT.endSec), only: "minus" },
            { from: "soft starts of words under the noise", size: soft(SOFT.startSec), only: "minus" },
            { from: "a sound that dies slowly", size: fallSec, only: "plus" },
            { from: "a sound that starts slowly", size: riseSec, only: "plus" },
            { from: "the echo of the room", size: room === null ? 0 : ROOM.dropErrorDb / room },
        ];
        return {
            fromSec,
            toSec,
            read: values[from - 1] >= line && values[to] >= line,
            slowSec: fallSec + riseSec,
            error: errorOf([
                { from: "start edge", size: edgeError(before) },
                { from: "end edge", size: edgeError(after) },
                ...others.filter(({ size }) => size > 0),
            ]),
        };
    });
}
