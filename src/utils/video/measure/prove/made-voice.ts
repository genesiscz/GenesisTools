import type { Span } from "../channel";
import type { SaidWord, Turn } from "../detector";

/** A voice that nobody has: a pulse train through the resonances of a mouth. */
export interface MadeVoice {
    name: string;
    /** The pitch that this voice comes back to. */
    hz: number;
    /** How far a stressed word rises, in semitones. */
    lift: number;
    /** The resonances against those of a grown man: a shorter mouth has higher ones. */
    mouth: number;
    /** Noise of the breath in the voice, 0..1. */
    breath: number;
}

export const MADE_VOICES: readonly MadeVoice[] = [
    { name: "low-1", hz: 86, lift: 3, mouth: 0.96, breath: 0.02 },
    { name: "low-2", hz: 98, lift: 5, mouth: 1, breath: 0.05 },
    { name: "low-3", hz: 109, lift: 2, mouth: 1.02, breath: 0.03 },
    { name: "low-4", hz: 121, lift: 6, mouth: 0.98, breath: 0.08 },
    { name: "middle-1", hz: 134, lift: 4, mouth: 1.04, breath: 0.04 },
    { name: "middle-2", hz: 149, lift: 3, mouth: 1.08, breath: 0.06 },
    { name: "middle-3", hz: 168, lift: 5, mouth: 1.1, breath: 0.1 },
    { name: "high-1", hz: 187, lift: 4, mouth: 1.15, breath: 0.05 },
    { name: "high-2", hz: 204, lift: 6, mouth: 1.17, breath: 0.08 },
    { name: "high-3", hz: 221, lift: 3, mouth: 1.18, breath: 0.03 },
    { name: "high-4", hz: 243, lift: 5, mouth: 1.2, breath: 0.07 },
    { name: "high-5", hz: 268, lift: 4, mouth: 1.24, breath: 0.05 },
];

export const MADE_RATE = 16_000;
/** The known pitch stands at each of these steps. */
const KNOWN_STEP_SEC = 0.01;
/** A phrase that stands out, in semitones: a voice that gets excited goes up by more than this. */
const RAISE = 7;

interface Syllable extends Span {
    vowel: number;
    /** Semitones over the line of the sentence. */
    lift: number;
}

interface MadeWord extends Span {
    text: string;
    syllables: Syllable[];
    /** A word can start with a hiss, which has no pitch. */
    hiss: Span | null;
}

interface Phrase extends Span {
    speaker: string;
    words: MadeWord[];
    /** Semitones over the other phrases of this voice. */
    raise: number;
}

/** The silence before a phrase: a pause of the same speaker or the time before an answer. */
export interface MadeSilence extends Span {
    kind: "pause" | "gap";
    speaker: string;
}

export interface MadeSpeech {
    samples: Float32Array;
    seconds: number;
    words: SaidWord[];
    turns: Turn[];
    silences: MadeSilence[];
    /** One phrase of each voice stands far over its others. */
    raised: ({ speaker: string } & Span)[];
    /** The pitch that was put in, for each speaker; NaN where nothing is voiced. */
    pitchOf: (speaker: string) => { stepSec: number; values: Float64Array };
}

/** The first four resonances of a, e, i, o and u of a grown man, in Hz. */
const VOWELS = [
    [730, 1090, 2440, 3400],
    [530, 1840, 2480, 3500],
    [270, 2290, 3010, 3600],
    [570, 840, 2410, 3300],
    [300, 870, 2240, 3300],
];
const WIDTHS = [80, 100, 140, 200];
const TEXTS = ["ma", "lona", "verida", "so", "nami", "toledo", "re", "bano", "mirela", "du"];

const between = (random: () => number, low: number, high: number): number => low + (high - low) * random();

function phraseAt(
    random: () => number,
    fromSec: number,
    { speaker, words }: { speaker: string; words: number }
): Phrase {
    const said: MadeWord[] = [];
    let at = fromSec;

    for (let i = 0; i < words; i++) {
        const start = at;
        const syllables = 1 + Math.floor(random() * 3);
        // The first sound of a phrase has to be a clear one, so that its start is a fact.
        const hiss = i > 0 && random() < 0.3 ? { fromSec: at, toSec: at + between(random, 0.05, 0.09) } : null;
        at = hiss?.toSec ?? at;
        const stressed = random() < 0.35 ? random() : 0;
        const spoken = Array.from({ length: syllables }, (_, k): Syllable => {
            const from = at;
            const to = from + between(random, 0.11, 0.2);
            at = to + (k < syllables - 1 ? between(random, 0.015, 0.035) : 0);
            return {
                fromSec: from,
                toSec: to,
                vowel: Math.floor(random() * VOWELS.length),
                lift: k === 0 ? stressed : 0,
            };
        });
        said.push({
            fromSec: start,
            toSec: at,
            text: TEXTS[Math.floor(random() * TEXTS.length)],
            syllables: spoken,
            hiss,
        });
        at += i < words - 1 ? between(random, 0.02, 0.06) : 0;
    }

    return { speaker, fromSec, toSec: at, words: said, raise: 0 };
}

/** Falls over a sentence and rises on the stressed syllables. */
function hzAt(voice: MadeVoice, phrase: Phrase, syllable: Syllable, atSec: number): number {
    const share = (atSec - phrase.fromSec) / (phrase.toSec - phrase.fromSec);
    const inside = (atSec - syllable.fromSec) / (syllable.toSec - syllable.fromSec);
    const semitones =
        phrase.raise +
        1.5 -
        3 * share +
        voice.lift * syllable.lift * Math.sin(Math.PI * Math.min(1, Math.max(0, inside)));
    return voice.hz * 2 ** (semitones / 12);
}

/** One resonance; it goes on ringing when nothing comes in, as a mouth does. */
class Resonance {
    private first = 0;
    private second = 0;

    next(input: number, hz: number, width: number): number {
        const decay = Math.exp((-Math.PI * width) / MADE_RATE);
        const turn = 2 * decay * Math.cos((2 * Math.PI * hz) / MADE_RATE);
        const output = (1 - turn + decay * decay) * input + turn * this.first - decay * decay * this.second;
        this.second = this.first;
        this.first = output;
        return output;
    }
}

/** The air through the vocal folds in one round (Rosenberg 1971): it opens, closes faster, and rests. */
function pulse(phase: number): number {
    const open = 0.4;
    const close = 0.16;

    if (phase < open) {
        return 0.5 * (1 - Math.cos((Math.PI * phase) / open));
    }

    return phase < open + close ? Math.cos((Math.PI * (phase - open)) / (2 * close)) : 0;
}

const EDGE_SEC = 0.012;
/** Loud at once and silent at once, as the start and the end that are known. */
const edgeAt = ({ fromSec, toSec }: Span, atSec: number): number =>
    Math.min(1, Math.max(0, (atSec - fromSec) / EDGE_SEC), Math.max(0, (toSec - atSec) / EDGE_SEC));

function speak(samples: Float32Array, voice: MadeVoice, phrases: readonly Phrase[], random: () => number): void {
    const mouth = WIDTHS.map(() => new Resonance());
    let phase = 0;
    let before = 0;

    for (const phrase of phrases) {
        for (const word of phrase.words) {
            if (word.hiss) {
                for (let i = Math.round(word.hiss.fromSec * MADE_RATE); i < word.hiss.toSec * MADE_RATE; i++) {
                    samples[i] += 0.06 * (random() - 0.5) * edgeAt(word.hiss, i / MADE_RATE);
                }
            }

            for (const syllable of word.syllables) {
                // A little of the sound goes on over the end of a syllable, until the mouth stops ringing.
                const last = Math.min(samples.length, Math.round((syllable.toSec + 0.01) * MADE_RATE));

                for (let i = Math.round(syllable.fromSec * MADE_RATE); i < last; i++) {
                    const atSec = i / MADE_RATE;
                    const edge = edgeAt(syllable, atSec);
                    phase = (phase + hzAt(voice, phrase, syllable, atSec) / MADE_RATE) % 1;
                    const air = pulse(phase) + voice.breath * (random() - 0.5);
                    let sound = (air - before) * edge;
                    before = air;

                    for (const [k, one] of mouth.entries()) {
                        sound = one.next(sound, VOWELS[syllable.vowel][k] * voice.mouth, WIDTHS[k]);
                    }

                    samples[i] += sound;
                }
            }
        }
    }
}

export interface SpeechAsk {
    seconds: number;
    voices: Readonly<Record<string, MadeVoice>>;
    random: () => number;
}

/**
 * Speech of one or two made voices with everything known: when each word and each silence is, and the pitch at each
 * moment. It is no language. With two voices they take turns, and the time before an answer is known too.
 */
export function madeSpeech({ seconds, voices, random }: SpeechAsk): MadeSpeech {
    const names = Object.keys(voices);
    const phrases: Phrase[] = [];
    const silences: MadeSilence[] = [];
    let at = 0.6;

    while (at < seconds - 4) {
        const last = phrases.at(-1);
        // Two to four phrases, and then the other voice.
        const own = last ? phrases.length - 1 - phrases.findLastIndex(({ speaker }) => speaker !== last.speaker) : 0;
        const turns = names.length > 1 && last !== undefined && own >= 2 + Math.floor(random() * 3);
        const speaker = turns ? names[(names.indexOf(last.speaker) + 1) % names.length] : (last?.speaker ?? names[0]);

        if (last) {
            const silence = between(random, 0.3, random() < 0.25 ? 3 : 1.2);
            silences.push({ fromSec: at, toSec: at + silence, kind: turns ? "gap" : "pause", speaker });
            at += silence;
        }

        const phrase = phraseAt(random, at, { speaker, words: 3 + Math.floor(random() * 6) });
        phrases.push(phrase);
        at = phrase.toSec;
    }

    const raised = names.flatMap((name) => {
        const own = phrases.filter(({ speaker }) => speaker === name);
        const one = own[Math.floor(own.length * between(random, 0.3, 0.7))];

        if (!one) {
            return [];
        }

        one.raise = RAISE;
        return [{ speaker: name, fromSec: one.fromSec, toSec: one.toSec }];
    });
    const samples = new Float32Array(Math.round(seconds * MADE_RATE));

    for (const name of names) {
        speak(
            samples,
            voices[name],
            phrases.filter(({ speaker }) => speaker === name),
            random
        );
    }

    const top = samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);

    for (let i = 0; i < samples.length; i++) {
        // A room is never silent: 60 dB under the voice.
        samples[i] = (0.5 * samples[i]) / top + 0.0008 * (random() - 0.5);
    }

    return {
        samples,
        seconds,
        silences,
        raised,
        words: phrases.flatMap(({ speaker, words }) =>
            words.map(({ fromSec, toSec, text }) => ({ fromSec, toSec, text, speaker, estimated: false }))
        ),
        turns: turnsOf(phrases),
        pitchOf(name) {
            const values = new Float64Array(Math.floor(seconds / KNOWN_STEP_SEC)).fill(Number.NaN);

            for (const phrase of phrases.filter(({ speaker }) => speaker === name)) {
                for (const syllable of phrase.words.flatMap(({ syllables }) => syllables)) {
                    const first = Math.ceil(syllable.fromSec / KNOWN_STEP_SEC);

                    for (let i = first; i * KNOWN_STEP_SEC < syllable.toSec; i++) {
                        values[i] = hzAt(voices[name], phrase, syllable, i * KNOWN_STEP_SEC);
                    }
                }
            }

            return { stepSec: KNOWN_STEP_SEC, values };
        },
    };
}

/** Phrases of one voice after each other are one turn, as a speaker finder gives them. */
function turnsOf(phrases: readonly Phrase[]): Turn[] {
    const turns: Turn[] = [];

    for (const { speaker, fromSec, toSec } of phrases) {
        const open = turns.at(-1);

        if (open?.speaker === speaker) {
            open.toSec = toSec;
        } else {
            turns.push({ speaker, fromSec, toSec });
        }
    }

    return turns;
}
