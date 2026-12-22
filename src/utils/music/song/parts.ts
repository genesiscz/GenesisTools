import { PALETTE } from "../palette";
import type { Section, Sketch } from "./sketch";

/** Sub notes live between E1 and D#2: under it a club system gives up, over it the floor stops shaking. */
export function subNote(midi: number): number {
    let note = midi;

    while (note > 39) {
        note -= 12;
    }

    while (note < 28) {
        note += 12;
    }

    return note;
}

export interface Beat {
    kick: string;
    /** The kick of every fourth bar. */
    turn?: string;
    snare?: string;
    /** Bars that alternate. */
    ghosts?: string[];
    hats?: string[];
    openHat?: string;
    ride?: string;
    shaker?: string;
}

/** Kicks of a two-step: the first is the plain one, the rest answer the snare in other places. */
export const TWO_STEP = ["X.........x.....", "X.....o...x.....", "X..x......x.....", "X.........x..o.."];
export const GHOSTS = [".......o.o.....o", "......o..o....o.", ".......o..o....o", "...o...o.o......"];
export const HATS = ["x.Xox.Xox.Xox.Xo", "xoXoxoXoxoXoxoXo", "..X...X...X...X.", "x.X.x.X.x.Xxx.X."];

/** One bar of drums. `last` cuts the bar short, so that a fill has room. */
export function beatBar(song: Sketch, bar: number, beat: Beat, last = 16): void {
    const cut = (line: string) => line.slice(0, last);
    song.line("kick", bar, cut(beat.kick), { velocity: 124 });
    song.line("snare", bar, cut(beat.snare ?? "....X.......X..."), {
        velocity: 125,
    });

    if (beat.ghosts) {
        song.line("ghost", bar, cut(beat.ghosts[bar % beat.ghosts.length]), { velocity: 105 });
    }

    if (beat.hats) {
        song.line("hat", bar, cut(beat.hats[bar % beat.hats.length]), { velocity: 112 });
    }

    if (beat.openHat) {
        song.line("openHat", bar, cut(beat.openHat), { velocity: 105 });
    }

    if (beat.ride) {
        song.line("ride", bar, cut(beat.ride), { velocity: 108 });
    }

    if (beat.shaker) {
        song.line("shaker", bar, cut(beat.shaker), { velocity: 105 });
    }
}

/** The second half of a bar that leads somewhere: a snare run, falling toms, a stop, or both hands. */
export function fill(song: Sketch, bar: number, big: boolean): void {
    const kind = song.pick(big ? ["run", "toms", "stop"] : ["run", "stop", "double"]);

    if (kind === "run") {
        [8, 10, 11, 12, 13, 14, 15].forEach((step, i) => {
            song.put("snare", bar, step, 1, 60, 72 + i * 8);
        });
    } else if (kind === "toms") {
        song.use("toms");
        [8, 9, 10, 11, 12, 13, 14, 15].forEach((step, i) => {
            song.put("toms", bar, step, 1, 57 - Math.floor(i / 2) * 4, 88 + (i % 2 ? 0 : 24));
        });
        song.put("snare", bar, 12, 2, 60, 122);
    } else if (kind === "double") {
        song.line("snare", bar, "........o.x.X.xX", { velocity: 124 });
        song.put("kick", bar, 10, 2, 60, 116);
    } else {
        song.put("snare", bar, 12, 2, 60, 126);
    }
}

/** The climb before a drop: a roll that doubles its speed, noise that opens, a tone that rises two octaves. */
export function lift(song: Sketch, section: Section): void {
    const from = section.from;
    const total = section.bars * 16 - 4;
    const end = from + total / 16;
    song.use("roll", "sweep", "siren", "swell");
    let step = 0;

    while (step < total) {
        const progress = step / total;
        const gap = [4, 4, 2, 2, 1, 1, 0.5][Math.min(6, Math.floor(progress * 7))];
        song.put("roll", from, step, gap, 50 + Math.round(progress * 12), 44 + progress * 80);
        step += gap;
    }

    song.put("sweep", from, 0, total, 60, 110);
    song.put("siren", from, 0, total, song.key.root + 12, 92);
    song.put("swell", from + section.bars - 1, 0, 16, 60, 115);
    song.lane("sweep", "cutoff", [
        [from, 0],
        [end, 5.5],
        [end + 0.01, 0],
    ]);
    song.lane("sweep", "level", [
        [from, -24],
        [end, 0],
    ]);
    song.lane("siren", "pitch", [
        [from, 0],
        [end, 24],
        [end + 0.01, 0],
    ]);
    song.lane("siren", "level", [
        [from, -26],
        [end, 0],
    ]);
}

/** The moment a section starts: cymbal, boom, and noise that falls away. */
export function land(song: Sketch, bar: number, force = 1): void {
    song.use("crash", "impact");
    song.put("crash", bar, 0, 16, 60, 118 * force);
    song.put("impact", bar, 0, 24, 36, 118 * force);

    if (force === 1) {
        if (!song.has("fall")) {
            song.voice("fall", PALETTE.sweep);
        }

        song.put("fall", bar, 0, 28, 60, 104);
        song.lane("fall", "cutoff", [
            [bar, 5.5],
            [bar + 1.75, 0],
        ]);
        song.lane("fall", "level", [
            [bar, -2],
            [bar + 1.75, -30],
        ]);
    }
}

/** Chords held or struck. `rhythm` is a list of [step, length] over the bars of one chord. */
export function chord(
    song: Sketch,
    name: string,
    bar: number,
    tones: number[],
    options: { rhythm?: [number, number][]; velocity?: number; strum?: number } = {}
): void {
    for (const [step, steps] of options.rhythm ?? [[0, 32]]) {
        tones.forEach((midi, i) => {
            song.put(name, bar, step + i * (options.strum ?? 0), steps, midi, (options.velocity ?? 96) - i * 2);
        });
    }
}

export interface DrumPlan {
    /** One beat for every sixteen bars. The last one stays. */
    beats: Beat[];
    /** A crash and a boom at the start. */
    land?: boolean;
    /** The name of a break part that plays under the kit, and how much its slices are thrown around, 0 to 1. */
    layer?: { name: string; wild: number };
}

/** Drums over a section. Every eighth bar turns with a fill, and every sixteenth with a bigger one. */
export function drums(song: Sketch, section: Section, options: DrumPlan): void {
    song.use("crash");

    for (let i = 0; i < section.bars; i++) {
        const bar = section.from + i;
        const beat = options.beats[Math.min(options.beats.length - 1, Math.floor(i / 16))];
        const turns = (i + 1) % 8 === 0;
        beatBar(song, bar, i % 4 === 3 ? { ...beat, kick: beat.turn ?? beat.kick } : beat, turns ? 8 : 16);

        if (turns) {
            fill(song, bar, (i + 1) % 16 === 0);
        }

        if (options.layer) {
            chop(song, options.layer.name, bar, { wild: options.layer.wild, last: turns ? 8 : 16 });
        }

        if (i % 16 === 0 && i > 0) {
            song.put("crash", bar, 0, 16, 60, 104);
        }
    }

    if (options.land) {
        land(song, section.from);
    }
}

/** The slices of a four-bar break, one for each sixteenth. MIDI 36 plays the first. */
const slice = (bar: number, step: number) => 36 + (bar % 4) * 16 + step;

/**
 * One bar of a break, thrown around as a sampler would. A slice may come from another bar, but from its own place in
 * it, so the groove holds; the backbeat may stutter; and now and then the tape goes back half a beat.
 */
export function chop(
    song: Sketch,
    name: string,
    bar: number,
    options: { wild: number; last?: number; velocity?: number } = { wild: 0 }
): void {
    const { wild } = options;
    const last = options.last ?? 16;
    const loud = options.velocity ?? 114;
    let step = 0;

    while (step < last) {
        const size = Math.min(last - step, song.pick([2, 2, 4]));

        if (!song.chance(wild)) {
            for (let i = 0; i < size; i++) {
                song.put(name, bar, step + i, 1, slice(bar, step + i), loud);
            }
        } else if (song.chance(0.45)) {
            const other = Math.floor(song.rand() * 4);

            for (let i = 0; i < size; i++) {
                song.put(name, bar, step + i, 1, slice(other, step + i), loud);
            }
        } else if (step >= 8 && song.chance(0.5)) {
            // The snare on the second beat, struck twice as often and louder each time.
            for (let i = 0; i < size * 2; i++) {
                song.put(name, bar, step + i / 2, 0.5, slice(0, 4), loud - 26 + (26 * i) / (size * 2));
            }
        } else {
            const back = step >= 2 ? 2 : 0;

            for (let i = 0; i < size; i++) {
                song.put(name, bar, step + i, 1, slice(bar, step + i - back), loud);
            }
        }

        step += size;
    }
}

/** The nearest note to `midi` that belongs to a chord. */
export function nearest(midi: number, tones: number[]): number {
    const classes = new Set(tones.map((tone) => tone % 12));

    for (let away = 0; away <= 6; away++) {
        for (const note of [midi - away, midi + away]) {
            if (classes.has(((note % 12) + 12) % 12)) {
                return note;
            }
        }
    }

    return midi;
}

/**
 * The chords of a song as they are played. They count from the start of each stretch, and a tune can enter in the
 * middle of one. So a tune asks here for the chord under a bar, and never counts from its own first bar.
 */
export class Harmony {
    private readonly starts: number[] = [];

    /** `chordAt` answers the chord at a bar of a stretch. */
    constructor(readonly chordAt: (bar: number) => number[]) {}

    /** The chords start again at this bar of the song. */
    begin(bar: number): void {
        this.starts.push(bar);
    }

    /** The chord that plays at a bar of the song. */
    under = (bar: number): number[] => this.chordAt(bar - Math.max(0, ...this.starts.filter((start) => start <= bar)));
}

/** A sung line: its syllables, where they fall in sixteenths, and the way the tune goes, in scale degrees. */
export interface Lyric {
    /** The words as a listener should hear them. */
    text: string;
    /** [syllable, step, length, degree]. */
    line: [string, number, number, number][];
}

/**
 * Sing a line over chords. Long syllables land on the nearest tone of the chord that sounds under them; short ones
 * keep the scale. `chordAt` answers the chord at a bar.
 */
export function singLine(
    song: Sketch,
    name: string,
    bar: number,
    options: { lyric: Lyric; centre: number; chordAt: (bar: number) => number[]; velocity?: number }
): void {
    for (const [word, step, steps, degree] of options.lyric.line) {
        const free = song.key.near(options.centre, degree);
        const midi = steps >= 3 ? nearest(free, options.chordAt(bar + Math.floor(step / 16))) : free;
        song.sing(name, bar, step, steps, midi, word, options.velocity);
    }
}

/** Two bars of tune: [step, length, degree]. */
export type Motif = [number, number, number][];

/** The five notes of a minor scale that never sound wrong, as scale degrees. */
const SAFE = [0, 2, 3, 4, 6];

/** A tune of two bars that walks in small steps over the five safe notes and comes to rest. */
export function motif(song: Sketch, rhythms: [number, number][][]): Motif {
    const rhythm = song.pick(rhythms);
    let place = song.pick([2, 3, 4, 5]);
    return rhythm.map(([step, steps], i) => {
        place += i === 0 ? 0 : song.pick([-2, -1, -1, 1, 1, 2]);
        place = Math.max(0, Math.min(8, place));
        const degree = SAFE[place % 5] + 7 * Math.floor(place / 5);
        return [step, steps, degree];
    });
}

/** Play a tune over chords: its long notes bend to the chord that sounds. */
export function playMotif(
    song: Sketch,
    name: string,
    bar: number,
    options: { motif: Motif; centre: number; chordAt: (bar: number) => number[]; velocity?: number }
): void {
    for (const [step, steps, degree] of options.motif) {
        const free = song.key.near(options.centre, degree);
        const midi = steps >= 4 ? nearest(free, options.chordAt(bar + Math.floor(step / 16))) : free;
        song.put(name, bar, step, steps, midi, options.velocity ?? 100);
    }
}
