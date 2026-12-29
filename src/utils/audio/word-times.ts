import { fft } from "../music/spectrum";

/**
 * When each word of a known text is said, found in the sound without a model. Czech and Slovak are written as they are
 * spoken, so each letter says what the sound must look like: a vowel is strong and low, an "s" is weak below and strong
 * above, a "p" is almost nothing. The path through the sound that fits these letters best, and stays near the times that
 * were given, gives the start of each word. Pure: the caller decodes the samples.
 */

export const WORD_TIMES_RATE = 16_000;
const STEP_SEC = 0.01;
const FRAME = 512;

interface Strengths {
    low: number;
    mid: number;
    high: number;
}

export interface RoughWord {
    text: string;
    fromSec: number;
    toSec: number;
    /** Spread over a sentence by its letters, so the time can be far off. */
    estimated: boolean;
}

export interface HeardWord {
    fromSec: number;
    toSec: number;
}

/** What a letter sounds like: the strength of three bands (180 to 1000 Hz, to 2.8 kHz, above 3.5 kHz), 0..1, and its length in steps. */
interface Letter extends Strengths {
    least: number;
    usual: number;
    most: number;
}

const LETTERS: ReadonlyArray<[letters: string, letter: Letter]> = [
    ["iyě", { low: 0.85, mid: 0.85, high: 0.35, least: 3, usual: 7, most: 22 }],
    ["íý", { low: 0.85, mid: 0.85, high: 0.35, least: 5, usual: 12, most: 34 }],
    ["eä", { low: 0.95, mid: 0.85, high: 0.3, least: 3, usual: 7, most: 22 }],
    ["é", { low: 0.95, mid: 0.85, high: 0.3, least: 5, usual: 12, most: 34 }],
    ["a", { low: 0.98, mid: 0.85, high: 0.25, least: 3, usual: 7, most: 22 }],
    ["á", { low: 0.98, mid: 0.85, high: 0.25, least: 5, usual: 12, most: 34 }],
    ["ouô", { low: 0.95, mid: 0.5, high: 0.15, least: 3, usual: 7, most: 22 }],
    ["óúů", { low: 0.95, mid: 0.5, high: 0.15, least: 5, usual: 12, most: 34 }],
    ["mnň", { low: 0.7, mid: 0.35, high: 0.08, least: 3, usual: 6, most: 16 }],
    ["ljrvľwĺŕ", { low: 0.72, mid: 0.5, high: 0.15, least: 2, usual: 5, most: 16 }],
    ["bdgďh", { low: 0.45, mid: 0.25, high: 0.1, least: 2, usual: 5, most: 12 }],
    ["ptkťq", { low: 0.1, mid: 0.2, high: 0.22, least: 3, usual: 8, most: 16 }],
    ["scx", { low: 0.12, mid: 0.35, high: 0.95, least: 4, usual: 9, most: 22 }],
    ["ščř", { low: 0.2, mid: 0.75, high: 0.9, least: 4, usual: 9, most: 22 }],
    ["zž", { low: 0.42, mid: 0.5, high: 0.8, least: 3, usual: 7, most: 18 }],
    ["f", { low: 0.1, mid: 0.25, high: 0.5, least: 4, usual: 8, most: 16 }],
];
const LETTER = new Map(LETTERS.flatMap(([letters, letter]) => Array.from(letters, (char) => [char, letter] as const)));
/** "ch" is one sound. */
const CH: Letter = { low: 0.15, mid: 0.45, high: 0.35, least: 4, usual: 8, most: 18 };
/** A digit is said as a word that nobody has written. */
const DIGIT: readonly string[] = ["t", "i", "n", "a"];

/** How the letters of an abbreviation are said: "GPS" is "gé pé es". */
const NAMES: Readonly<Record<string, string>> = {
    ...{
        a: "á",
        b: "bé",
        c: "cé",
        d: "dé",
        e: "é",
        f: "ef",
        g: "gé",
        h: "há",
        i: "í",
        j: "jé",
        k: "ká",
        l: "el",
        m: "em",
    },
    ...{
        n: "en",
        o: "ó",
        p: "pé",
        q: "kvé",
        r: "er",
        s: "es",
        t: "té",
        u: "ú",
        v: "vé",
        w: "vé",
        x: "iks",
        y: "í",
        z: "zet",
    },
};
const ABBREVIATION = /^[A-Z]{2,4}$/;

/** What is said for each word. In a text that is written in capitals only, nothing tells an abbreviation. */
function spokenOf(words: readonly RoughWord[]): string[] {
    const isUsual = words.some((word) => /\p{Ll}/u.test(word.text));
    return words.map(({ text }) => {
        const bare = text.replace(/[^\p{L}\p{N}]/gu, "");
        return isUsual && ABBREVIATION.test(bare)
            ? Array.from(bare.toLowerCase(), (letter) => NAMES[letter]).join("")
            : text;
    });
}

function lettersOf(word: string): Letter[] {
    const plain = word.toLowerCase().normalize("NFC");
    const sounds: Letter[] = [];

    for (let at = 0; at < plain.length; at++) {
        if (plain.startsWith("ch", at)) {
            sounds.push(CH);
            at++;
            continue;
        }

        const chars = /\d/.test(plain[at]) ? DIGIT : [plain[at]];
        sounds.push(...chars.flatMap((char) => LETTER.get(char) ?? LETTER.get(char.normalize("NFD")[0]) ?? []));
    }

    return sounds.length > 0 ? sounds : [CH];
}

/** The strengths of each 10 ms, in dB. */
export type SpeechShape = Record<keyof Strengths, Float32Array>;

export function speechShape(samples: Float32Array): SpeechShape {
    const step = Math.round(WORD_TIMES_RATE * STEP_SEC);
    const steps = Math.max(0, Math.floor(samples.length / step));
    const low = new Float32Array(steps);
    const mid = new Float32Array(steps);
    const high = new Float32Array(steps);
    const [re, im] = [new Float64Array(FRAME), new Float64Array(FRAME)];
    const bin = (hz: number) => Math.round((hz * FRAME) / WORD_TIMES_RATE);
    const energy = (from: number, to: number) => {
        let sum = 0;

        for (let at = bin(from); at < bin(to); at++) {
            sum += re[at] ** 2 + im[at] ** 2;
        }

        return 10 * Math.log10(sum + 1e-9);
    };

    for (let at = 0; at < steps; at++) {
        const from = Math.round((at + 0.5) * step - FRAME / 2);

        for (let index = 0; index < FRAME; index++) {
            re[index] = (samples[from + index] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * index) / FRAME));
            im[index] = 0;
        }

        fft(re, im);
        low[at] = energy(180, 1000);
        mid[at] = energy(1000, 2800);
        high[at] = energy(3500, 7600);
    }

    return { low, mid, high };
}

/** Between the strongest vowel and the weakest sound that still counts. */
const VOICE_DB = 30;

/** 0 where it is as quiet as in the pauses, 1 where the voice is strong. */
function against(values: Float32Array): Float32Array {
    const sorted = Float32Array.from(values).sort();
    const at = (share: number) => sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? 0;
    const strong = at(0.93);
    // Without this limit the silence of a studio makes every sound look strong.
    const rest = Math.max(at(0.08), strong - VOICE_DB);
    const room = Math.max(6, strong - rest);
    return values.map((value) => Math.min(1.1, Math.max(0, (value - rest) / room)));
}

/**
 * A "p" or a "t" begins with closed lips and silence, and nobody hears a word before they open. So the word begins with
 * the first step that is heard, at the latest where its first sound ends.
 */
function firstHeard({ shape, pause, start, until }: Heard): number {
    const heard = (step: number) =>
        shape.low[step] > pause.low + LOUDER ||
        shape.mid[step] > pause.mid + LOUDER ||
        shape.high[step] > pause.high + LOUDER;
    let step = start;

    while (step < until - 1 && !heard(step)) {
        step++;
    }

    return step;
}

interface Heard {
    shape: SpeechShape;
    pause: Strengths;
    start: number;
    until: number;
}

/** This much stronger than the pauses, and a person hears it. */
const LOUDER = 0.45;
/** The quietest share of a stretch. Taken as its pauses, also where a game goes on behind them. */
const RESTS = 0.4;
const mean = (values: Float32Array, at: readonly number[]) =>
    at.reduce((sum, index) => sum + values[index], 0) / Math.max(1, at.length);

/** What a pause sounds like here: behind a voice a game goes on. */
function pauseOf({ low, mid, high }: SpeechShape): Strengths {
    const quietest = Array.from(low, (value, index) => ({ index, value: value + mid[index] }))
        .sort((a, b) => a.value - b.value)
        .slice(0, Math.ceil(low.length * RESTS))
        .map(({ index }) => index);
    return { low: mean(low, quietest), mid: mean(mid, quietest), high: Math.min(0.5, mean(high, quietest)) };
}
/** How much a wrong strength, a wrong length and a wrong place cost against each other. */
const COST = {
    mid: 0.4,
    high: 0.7,
    length: 0.25,
    pause: 0.4,
    /** Against the given time: one that was only spread over a line says little. */
    place: { timed: 1.3, estimated: 0.2 },
};
/** How far the given times are usually off. */
const OFF_SEC = { timed: 0.18, estimated: 0.7 };
const FAR = 1e9;

/** The price of a word this many times `OFF_SEC` away. No caption track is wrong by much more than that. */
function placeCost(away: number): number {
    return away < 1 ? away ** 2 : away < 1.5 ? 2 * away - 1 : 2 + 8 * (away - 1.5);
}

interface Sound extends Letter {
    word: number;
    first: boolean;
}

/**
 * The start and the end of each word, in the clock of the given times. `fromSec` is where `shape` begins on that clock.
 * Null when the sound is too short for the words.
 */
export function hearWords(shape: SpeechShape, words: readonly RoughWord[], fromSec: number): HeardWord[] | null {
    const steps = shape.low.length;
    const sounds: Sound[] = spokenOf(words).flatMap((word, index) =>
        lettersOf(word).map((letter, at) => ({ ...letter, word: index, first: at === 0 }))
    );
    const least = sounds.reduce((sum, sound) => sum + sound.least, 0);

    if (steps < least || sounds.length === 0) {
        return null;
    }

    const [low, mid, high] = [against(shape.low), against(shape.mid), against(shape.high)];
    const costs = (wanted: Strengths) => {
        const sums = new Float64Array(steps + 1);

        for (let at = 0; at < steps; at++) {
            sums[at + 1] =
                sums[at] +
                (low[at] - wanted.low) ** 2 +
                COST.mid * (mid[at] - wanted.mid) ** 2 +
                COST.high * (high[at] - wanted.high) ** 2;
        }

        return sums;
    };
    const known = new Map<string, Float64Array>();
    const costOf = (letter: Strengths) => {
        const key = `${letter.low}|${letter.mid}|${letter.high}`;
        const sums = known.get(key) ?? costs(letter);
        known.set(key, sums);
        return sums;
    };
    const pause = pauseOf({ low, mid, high });
    const quiet = costOf(pause);
    // Speech that is slower or faster than usual stretches every sound alike. Only what is heard counts, not the pauses.
    const active = low.reduce(
        (sum, value, at) => sum + (value > pause.low + 0.2 || high[at] > pause.high + 0.2 ? 1 : 0),
        0
    );
    const given = words.reduce((sum, word) => sum + Math.max(0.05, word.toSec - word.fromSec), 0) / STEP_SEC;
    const spoken = Math.min(given, active);
    const tempo = Math.min(1.8, Math.max(0.6, spoken / sounds.reduce((sum, sound) => sum + sound.usual, 0)));
    // best[at]: the cheapest way to have said everything so far by step `at`, a pause after the last word included.
    let best = Float64Array.from({ length: steps + 1 }, (_, at) => quiet[at] * 0.6);
    const lengths = sounds.map(() => new Uint16Array(steps + 1));
    // A silence in a long recording has more steps than 16 bits hold. A sound never does.
    const pauses = sounds.map(() => new Uint32Array(steps + 1));

    for (const [index, sound] of sounds.entries()) {
        const cost = costOf(sound);
        const said = new Float64Array(steps + 1).fill(FAR);
        const word = words[sound.word];
        const kind = word.estimated ? "estimated" : "timed";
        const off = OFF_SEC[kind] / STEP_SEC;
        const place = (word.fromSec - fromSec) / STEP_SEC;
        const usual = sound.usual * tempo;
        const most = Math.min(steps, Math.ceil(sound.most * Math.max(1, tempo)));

        for (let end = sound.least; end <= steps; end++) {
            for (let length = sound.least; length <= Math.min(most, end); length++) {
                const start = end - length;
                const before = best[start];

                if (before >= FAR) {
                    continue;
                }

                const away = Math.abs(start - place) / off;
                const total =
                    before +
                    cost[end] -
                    cost[start] +
                    COST.length * Math.log(length / usual) ** 2 * 2 +
                    (sound.first ? COST.place[kind] * placeCost(away) : 0);

                if (total < said[end]) {
                    said[end] = total;
                    lengths[index][end] = length;
                }
            }
        }

        const next = Float64Array.from(said);

        if (sounds[index + 1]?.first !== false) {
            // A pause costs once, so words that belong together stay together. After a comma or a point it is free.
            const breaks = /[.,!?…:;]["“”'»]*$/u.test(word.text) ? 0 : COST.pause;
            let from = 0;

            for (let at = 1; at <= steps; at++) {
                const kept = said[from] + quiet[at] - quiet[from];

                if (said[at] < kept) {
                    from = at;
                } else if (at - from >= 3 && kept + breaks < next[at]) {
                    next[at] = kept + breaks;
                    pauses[index][at] = at - from;
                }
            }
        }

        best = next;
    }

    let end = 0;
    let cheapest = FAR;

    for (let at = 0; at <= steps; at++) {
        const total = best[at] + (quiet[steps] - quiet[at]) * 0.6;

        if (total < cheapest) {
            cheapest = total;
            end = at;
        }
    }

    if (cheapest >= FAR) {
        return null;
    }

    const heard: HeardWord[] = words.map(() => ({ fromSec: 0, toSec: 0 }));

    for (let index = sounds.length - 1; index >= 0; index--) {
        const sound = sounds[index];
        const until = end - pauses[index][end];
        const start = until - lengths[index][until];

        if (sounds[index + 1]?.first !== false) {
            heard[sound.word].toSec = fromSec + until * STEP_SEC;
        }

        if (sound.first) {
            heard[sound.word].fromSec =
                fromSec + firstHeard({ shape: { low, mid, high }, pause, start, until }) * STEP_SEC;
        }

        end = start;
    }

    return heard;
}
