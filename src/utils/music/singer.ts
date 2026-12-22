import { gain, hertz, RATE, random, type Stereo, Svf, stereo } from "./dsp";
import { musicCheckpoint } from "./process";
import type { Note, SingerSource } from "./types";

const TAU = Math.PI * 2;
const CONTROL = 24;
const FORMANTS = 5;

interface Sound {
    /** The first three resonances of the mouth in Hz, for a middle voice. */
    formants: [number, number, number];
    /** Level of the vocal cords, 0 to 1. */
    voice: number;
    /** Level of breath through the mouth. */
    breath?: number;
    /** Noise made at the teeth or lips: its level, centre and width. */
    hiss?: { level: number; centre: number; q: number };
    /** Seconds. A vowel has none: it holds until the next sound. */
    length?: number;
    /** A stop: silent until its last part, then this noise. */
    burst?: { level: number; centre: number; q: number };
}

const vowel = (a: number, b: number, c: number): Sound => ({ formants: [a, b, c], voice: 1 });
const hum = (a: number, b: number, c: number, voice: number, length: number): Sound => ({
    formants: [a, b, c],
    voice,
    length,
});
const hiss = (level: number, centre: number, q: number, length: number, voice = 0): Sound => ({
    formants: [400, 1500, 2600],
    voice,
    hiss: { level, centre, q },
    length,
});
const stop = (level: number, centre: number, q: number, voiced: boolean, locus: number): Sound => ({
    formants: [280, locus, 2600],
    voice: voiced ? 0.12 : 0,
    breath: voiced ? 0 : 0.5,
    length: voiced ? 0.055 : 0.085,
    burst: { level, centre, q },
});

/** The sounds of English in ARPABET, by the resonances that phonetics tables print. */
const SOUNDS: Record<string, Sound> = {
    AA: vowel(760, 1150, 2500),
    AE: vowel(690, 1720, 2450),
    AH: vowel(640, 1190, 2440),
    AO: vowel(580, 880, 2450),
    EH: vowel(550, 1840, 2520),
    ER: vowel(490, 1350, 1720),
    IH: vowel(400, 1990, 2600),
    IY: vowel(290, 2350, 3050),
    OH: vowel(500, 900, 2400),
    UH: vowel(450, 1050, 2300),
    UW: vowel(320, 900, 2250),
    L: hum(360, 1050, 2800, 0.55, 0.06),
    R: hum(330, 1100, 1500, 0.55, 0.06),
    W: hum(300, 640, 2200, 0.5, 0.06),
    Y: hum(270, 2250, 3000, 0.5, 0.055),
    M: hum(250, 1000, 2200, 0.34, 0.07),
    N: hum(250, 1550, 2600, 0.34, 0.065),
    NG: hum(260, 2050, 2700, 0.3, 0.08),
    S: hiss(0.55, 7400, 1.4, 0.1),
    Z: hiss(0.35, 7000, 1.4, 0.08, 0.3),
    SH: hiss(0.6, 3300, 1.6, 0.1),
    F: hiss(0.2, 5200, 0.5, 0.09),
    V: hiss(0.12, 4500, 0.5, 0.06, 0.4),
    TH: hiss(0.17, 6000, 0.5, 0.08),
    DH: hiss(0.08, 5000, 0.5, 0.045, 0.45),
    HH: { formants: [600, 1500, 2600], voice: 0, breath: 0.75, length: 0.07 },
    P: stop(0.5, 900, 0.8, false, 850),
    B: stop(0.3, 700, 0.8, true, 850),
    T: stop(0.7, 5200, 1.1, false, 1800),
    D: stop(0.4, 4200, 1, true, 1750),
    K: stop(0.65, 2100, 1.6, false, 2100),
    G: stop(0.4, 1800, 1.5, true, 2000),
    CH: { ...stop(0.75, 3300, 1.4, false, 2000), length: 0.11 },
    JH: { ...stop(0.5, 3100, 1.4, true, 2000), length: 0.08 },
};

/** Vowels that move while they sound. */
const GLIDES: Record<string, [string, string]> = {
    AY: ["AA", "IY"],
    EY: ["EH", "IY"],
    OW: ["OH", "UW"],
    AW: ["AA", "UW"],
    OY: ["AO", "IY"],
};

interface Segment {
    from: number;
    to: number;
    sound: Sound;
}

const isVowel = (sound: Sound) => sound.length === undefined;

function parse(word: string): Sound[] {
    return word
        .trim()
        .toUpperCase()
        .split(/\s+/)
        .flatMap((token) => GLIDES[token] ?? [token])
        .map((token) => {
            const sound = Object.hasOwn(SOUNDS, token) ? SOUNDS[token] : undefined;

            if (!sound) {
                const known = [...Object.keys(SOUNDS), ...Object.keys(GLIDES)].join(", ");
                throw new Error(
                    `Unknown sound ${token} in "${word}"; a syllable is ARPABET, such as "F AO L": ${known}`
                );
            }

            return sound;
        });
}

/** Lay the syllable out in time: the vowel lands on the note, its consonants stand before it and at its end. */
function phrase(notes: Note[], words: string[]): Segment[] {
    const segments: Segment[] = [];
    const length = (sounds: Sound[]) => sounds.reduce((sum, sound) => sum + (sound.length ?? 0), 0);
    const syllables = notes.map((_, index) => {
        const sounds = parse(words[index % words.length]);
        const first = sounds.findIndex(isVowel);

        if (first < 0) {
            throw new Error(`The syllable "${words[index % words.length]}" has no vowel to sing`);
        }

        return { sounds, first, onsetTime: length(sounds.slice(0, first)) };
    });
    let cursor = 0;

    notes.forEach((note, index) => {
        const { sounds, first, onsetTime } = syllables[index];
        const last = sounds.findLastIndex(isVowel);
        const onset = sounds.slice(0, first);
        const core = sounds.slice(first, last + 1);
        const coda = sounds.slice(last + 1);
        const codaTime = length(coda);
        const next = notes[index + 1];
        const span = next ? Math.min(note.duration, next.at - note.at) : note.duration;
        // The consonants of the next syllable stand before its beat, so this one makes room and still ends its word.
        const room = next ? next.at - syllables[index + 1].onsetTime : Number.POSITIVE_INFINITY;
        const end = Math.min(note.at + span, Math.max(note.at + span * 0.5, room));
        // A short note squeezes its consonants, so that a vowel is always heard.
        const squeeze = Math.min(1, ((end - note.at) * 0.45) / Math.max(0.001, codaTime));
        // Where there is no room before the note, the onset takes at most a part of it.
        let at = Math.max(cursor, note.at - onsetTime);
        const press = Math.min(1, (note.at + (end - note.at) * 0.3 - at) / Math.max(0.001, onsetTime));
        cursor = end;

        for (const sound of onset) {
            segments.push({ from: at, to: at + (sound.length ?? 0) * press, sound });
            at += (sound.length ?? 0) * press;
        }

        const vowelEnd = end - codaTime * squeeze;
        // A moving vowel stays on its first half most of the time.
        core.forEach((sound, i) => {
            const to = i === core.length - 1 ? vowelEnd : at + (vowelEnd - at) * 0.62;
            segments.push({ from: at, to, sound });
            at = to;
        });

        for (const sound of coda) {
            segments.push({ from: at, to: at + (sound.length ?? 0) * squeeze, sound });
            at += (sound.length ?? 0) * squeeze;
        }
    });

    return segments;
}

/** A two-pole resonance with unity gain at 0 Hz. In a row they give each vowel its natural balance. */
class Resonance {
    private a = 1;
    private b = 0;
    private c = 0;
    private y1 = 0;
    private y2 = 0;

    set(frequency: number, width: number): void {
        const r = Math.exp((-Math.PI * width) / RATE);
        this.c = -r * r;
        this.b = 2 * r * Math.cos((TAU * Math.min(frequency, 20000)) / RATE);
        this.a = 1 - this.b - this.c;
    }

    tick(x: number): number {
        const y = this.a * x + this.b * this.y1 + this.c * this.y2;
        this.y2 = this.y1;
        this.y1 = y;
        return y;
    }
}

const WIDTHS = [75, 95, 130, 190, 260];

async function singLayer(options: {
    source: SingerSource;
    notes: Note[];
    segments: Segment[];
    out: Stereo;
    seed: number;
    pan: number;
    level: number;
}): Promise<void> {
    const { source, notes, segments, out } = options;
    const rand = random(options.seed);
    const size = source.size * (1 + (rand() - 0.5) * 0.05);
    const detune = (rand() - 0.5) * 0.16;
    const late = rand() * 0.014;
    const wobble = 5.1 + rand() * 0.9;
    const mouth = Array.from({ length: FORMANTS }, () => new Resonance());
    const teeth = new Svf();
    const now = [500, 1500, 2500];
    let voice = 0;
    let breath = 0;
    let noise = 0;
    let segment = 0;
    let note = 0;
    let pitch = notes[0].midi;
    let phase = rand();
    let drift = 0;
    let tilt = 0;
    let step = 0;
    let loud = 0;
    let warm = 0;
    let level = 0;
    const slide = source.glide > 0 ? 1 - Math.exp(-CONTROL / (source.glide * 0.4 * RATE)) : 1;
    const start = Math.max(0, Math.floor((segments[0].from + late) * RATE) - CONTROL);
    const end = Math.min(out.left.length, Math.ceil((segments[segments.length - 1].to + 0.35) * RATE));
    const left = options.level * Math.min(1, 1 - options.pan);
    const right = options.level * Math.min(1, 1 + options.pan);

    for (let n = start; n < end; n++) {
        if ((n - start) % 8192 === 0) {
            await musicCheckpoint();
        }

        if ((n - start) % CONTROL === 0) {
            const t = n / RATE - late;

            while (segment < segments.length - 1 && segments[segment + 1].from <= t) {
                segment++;
            }

            while (note < notes.length - 1 && notes[note + 1].at - 0.03 <= t) {
                note++;
            }

            const { from, to, sound } = segments[segment];
            const sounding = t >= from && t < to;
            const place = (t - from) / Math.max(0.001, to - from);
            const stopped = sound.burst !== undefined && place < 0.45;
            const next = segments[segment + 1];
            // The mouth moves ahead: a consonant already leans toward the vowel after it.
            const aim = !isVowel(sound) && next && next.from - to < 0.02 && place > 0.5 ? next.sound : sound;

            for (let i = 0; i < 3; i++) {
                now[i] += (aim.formants[i] - now[i]) * (isVowel(sound) ? 0.035 : 0.06);
                mouth[i].set(now[i] * size, WIDTHS[i] * (1 + 0.5 * source.breath));
            }

            mouth[3].set(3450 * size, WIDTHS[3]);
            mouth[4].set(4300 * size, WIDTHS[4]);
            const held = t - notes[note].at;
            const swell = Math.min(1, Math.max(0, (held - 0.22) / 0.35));
            drift += (rand() - 0.5) * 0.012 - drift * 0.01;
            pitch += (notes[note].midi - pitch) * slide;
            const bend =
                swell * source.vibrato * 0.5 * Math.sin(TAU * wobble * t) - 0.35 * Math.exp(-Math.max(0, held) / 0.035);
            step = hertz(pitch + detune + drift + bend) / RATE;
            const wanted = sounding && !stopped ? sound.voice : 0;
            voice += (wanted - voice) * (wanted > voice ? 0.06 : 0.035);
            const air = sounding && !stopped ? (sound.breath ?? 0) + sound.voice * source.breath * 0.22 : 0;
            breath += (air - breath) * 0.09;
            const edge = sound.hiss ?? (place > 0.45 ? sound.burst : undefined);
            const spit = sounding && edge ? edge.level * (sound.burst ? Math.exp(-(place - 0.45) * 7) : 1) : 0;
            noise += (spit - noise) * 0.2;
            loud += ((notes[note].velocity / 127) ** 1.2 - loud) * 0.03;

            if (edge) {
                teeth.set(edge.centre * size ** 0.4, edge.q);
            }
        }

        phase += step;

        if (phase >= 1) {
            phase -= 1;
        }

        // The flow through the cords: it opens slowly and shuts fast. The shutting is where the brightness comes from.
        let pulse = 1 - 2 * phase;

        if (phase < step) {
            const x = phase / step;
            pulse -= -(x + x - x * x - 1);
            pulse -= 2 * (1 - x) * (1 - x) - (1 - x) * (1 - x);
        }

        const white = rand() * 2 - 1;
        tilt += (pulse - tilt) * 0.72;
        let sample = tilt * voice + white * breath * 0.35;

        for (const resonance of mouth) {
            sample = resonance.tick(sample);
        }

        // The ring above 2 kHz that a trained voice has, and that lets it stand over an orchestra.
        sample += (sample - warm) * 2.4;
        warm += (sample - warm) * 0.2;
        // Open vowels are 20 dB louder than closed ones. A singer evens that out, and so does the desk.
        const size2 = Math.abs(sample);
        level += (size2 - level) * (size2 > level ? 0.004 : 0.0004);
        sample *= 0.42 / (level + 0.05) ** 0.72;
        teeth.tick(white);
        sample = (sample * 0.5 + teeth.band * noise * 1.5) * loud;
        out.left[n] += sample * left;
        out.right[n] += sample * right;
    }
}

/** Sing one syllable per note. Each layer is another take: its own throat, timing, vibrato and place in the picture. */
export async function sing(options: {
    source: SingerSource;
    notes: Note[];
    samples: number;
    seed: number;
}): Promise<Stereo> {
    const { source } = options;
    const out = stereo(options.samples);
    const notes = [...options.notes].sort((a, b) => a.at - b.at);

    if (notes.length === 0) {
        return out;
    }

    const segments = phrase(notes, source.words);

    for (let layer = 0; layer < source.layers; layer++) {
        const side = source.layers === 1 ? 0 : (layer / (source.layers - 1)) * 2 - 1;
        await singLayer({
            source,
            notes,
            segments,
            out,
            seed: options.seed + layer * 7919,
            pan: side * source.spread,
            level: gain(-3 * Math.log2(source.layers)),
        });
    }

    return out;
}
