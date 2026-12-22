const LETTERS: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

export const SCALES = {
    minor: [0, 2, 3, 5, 7, 8, 10],
    dorian: [0, 2, 3, 5, 7, 9, 10],
    phrygian: [0, 1, 3, 5, 7, 8, 10],
    harmonic: [0, 2, 3, 5, 7, 8, 11],
    major: [0, 2, 4, 5, 7, 9, 11],
    lydian: [0, 2, 4, 6, 7, 9, 11],
} satisfies Record<string, number[]>;

export type ScaleName = keyof typeof SCALES;

/** "F#", "Bb" or "F" as a pitch class, 0 to 11. */
export function pitchClass(name: string): number {
    const match = /^([A-Ga-g])([#b]?)$/.exec(name.trim());

    if (!match) {
        throw new Error(`${name} is not a note name; write a letter with # or b, such as F# or Bb`);
    }

    const shift = match[2] === "#" ? 1 : match[2] === "b" ? -1 : 0;
    return (LETTERS[match[1].toUpperCase()] + shift + 12) % 12;
}

export class Key {
    private readonly steps: number[];

    constructor(
        /** MIDI note of the lowest root that is used, such as 29 for a sub in F. */
        readonly root: number,
        readonly scale: ScaleName
    ) {
        this.steps = SCALES[scale];
    }

    /** The MIDI note of a scale degree. 0 is the root, 7 the root an octave up, -1 the note under it. */
    note(degree: number, octave = 0): number {
        const size = this.steps.length;
        const turn = Math.floor(degree / size);
        return this.root + this.steps[degree - turn * size] + 12 * (turn + octave);
    }

    /**
     * The note `degree` steps of the scale over a root, where the root is the one closest to `midi`. All degrees count
     * from that one root, so a tune keeps its shape: degree 7 lies an octave over degree 0 and never folds onto it.
     */
    near(midi: number, degree: number): number {
        const octave = Math.round((midi - this.root) / 12);
        return this.note(degree, octave);
    }

    /** Thirds stacked on a degree: 3 tones are a triad, 4 a seventh, 5 a ninth. */
    chord(degree: number, tones = 4, octave = 0): number[] {
        return Array.from({ length: tones }, (_, i) => this.note(degree + i * 2, octave));
    }
}

/**
 * Put each chord in the inversion that moves least from the one before it, inside a window of pitches. This is what a
 * pianist's hand does, and what makes four chords sound like one phrase.
 */
export function leadVoices(chords: number[][], low = 52, high = 76): number[][] {
    let last: number[] | undefined;
    return chords.map((chord) => {
        const classes = chord.map((note) => ((note % 12) + 12) % 12);
        const from = last;

        if (!from) {
            last = classes.map((pitch) => low + ((((pitch - low) % 12) + 12) % 12)).sort((a, b) => a - b);
            return last;
        }

        last = classes
            .map((pitch, i) => {
                const aim = from[Math.min(i, from.length - 1)];
                const near = aim + ((((pitch - aim) % 12) + 18) % 12) - 6;
                return near < low ? near + 12 : near > high ? near - 12 : near;
            })
            .sort((a, b) => a - b)
            // Two tones on one key become an octave.
            .map((note, i, all) => (i > 0 && note === all[i - 1] ? note + 12 : note));
        return last;
    });
}

/** Spread `hits` as evenly as they go over `steps` (Bjorklund): 3 over 8 is the tresillo, x..x..x. */
export function euclid(hits: number, steps: number, turn = 0): boolean[] {
    return Array.from({ length: steps }, (_, i) => (((i + turn) % steps) * hits) % steps < hits);
}
