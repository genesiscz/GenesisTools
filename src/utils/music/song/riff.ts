import type { Sketch } from "./sketch";

/** One note of a bass riff. `voice` picks the instrument, `shape` how far its table is open (0 to 1). */
export interface RiffNote {
    step: number;
    steps: number;
    degree: number;
    voice: number;
    shape: number;
    velocity: number;
}

/** Two bars of bass. */
export type Riff = RiffNote[];

/** Half a bar of rhythm: [step, length]. The tail after a note is as important as the note. */
type Cell = [number, number][];

const cell = (...notes: [number, number][]): Cell => notes;
const third = 8 / 6;

export const DRIVING: Cell[] = [
    cell([0, 3], [3, 3], [6, 1.6]),
    cell([0, 1.7], [2, 0.8], [3, 2.6], [6, 0.8], [7, 0.8]),
    cell([0, 3.7], [4, 0.8], [6, 1.6]),
    cell([0, 0.8], [2, 0.8], [4, 2.6], [7, 0.8]),
    cell([0, 5.6], [6, 0.8], [7, 0.8]),
    cell([2, 1.7], [4, 0.8], [5, 2.7]),
    cell([0, third], [third, third], [2 * third, third], [4, 3.6]),
];

export const BOUNCING: Cell[] = [
    cell([0, 2.6], [3, 2.6], [6, 1.6]),
    cell([0, 1.6], [3, 0.8], [4, 1.6], [6, 1.6]),
    cell([0, 1.2], [2, 1.2], [3, 1.2], [6, 1.6]),
    cell([0, 3.6], [6, 1.6]),
    cell([1, 0.8], [2, 1.7], [5, 0.8], [6, 1.7]),
    cell([0, third * 0.9], [third, third * 0.9], [third * 2, third * 0.9], [4, 1.6], [6, 1.6]),
];

export interface RiffPlan {
    cells: Cell[];
    /** Degrees that a riff leaves the root for. */
    away: number[];
    /** How many instruments take turns. */
    voices: number;
    /** Share of the notes that leave the root. */
    restless: number;
}

/**
 * Two bars that a listener can hum after one round: the first half bar comes back in the second bar, and the end of
 * the riff is the only part that is allowed to surprise.
 */
export function riff(song: Sketch, options: RiffPlan): Riff {
    const theme = song.pick(options.cells);
    const reply = song.pick(options.cells);
    const twist = song.pick(options.cells);
    const main = Math.floor(song.rand() * options.voices);
    const other = (main + 1) % options.voices;
    const melody = theme.map(() => (song.chance(options.restless * 0.5) ? song.pick(options.away) : 0));
    const shapes = theme.map(() => song.rand());
    return [theme, reply, theme, twist].flatMap((notes, half) =>
        notes.map(([step, steps], i) => {
            const again = half === 0 || half === 2;
            return {
                step: half * 8 + step,
                steps,
                degree: again ? melody[i] : song.chance(options.restless) ? song.pick(options.away) : 0,
                voice: again ? main : i === notes.length - 1 || song.chance(0.35) ? other : main,
                shape: again ? shapes[i] : song.rand(),
                velocity: i === 0 ? 118 : song.pick([92, 104, 112]),
            };
        })
    );
}

/** The same riff with a new last half bar: the ear knows it, and it still goes somewhere. */
export function vary(song: Sketch, from: Riff, options: RiffPlan): Riff {
    return [...from.filter((note) => note.step < 24), ...riff(song, options).filter((note) => note.step >= 24)];
}
