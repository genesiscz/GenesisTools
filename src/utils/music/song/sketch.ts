import type { PartSetup } from "../compose";
import { grid } from "../compose";
import { random } from "../dsp";
import { PALETTE } from "../palette";
import type { Key } from "../theory";
import { type Bus, type Lane, type Note, type Room, type Score, scoreSchema } from "../types";

export interface Section {
    from: number;
    bars: number;
}

/** Where a drum and bass record turns, in bars. A DJ counts on the multiples of sixteen. */
export interface Plan {
    intro: Section;
    build: Section;
    drop: Section;
    bridge: Section;
    build2: Section;
    drop2: Section;
    outro: Section;
    bars: number;
}

export const SONG_LENGTHS = ["full", "short"] as const;
export type SongLength = (typeof SONG_LENGTHS)[number];

const LENGTHS: Record<SongLength, number[]> = {
    short: [16, 8, 32, 16, 8, 32, 16],
    full: [32, 8, 64, 24, 8, 64, 24],
};

export function plan(length: SongLength): Plan {
    let from = 0;
    const [intro, build, drop, bridge, build2, drop2, outro] = LENGTHS[length].map((bars) => {
        const section = { from, bars };
        from += bars;
        return section;
    });
    return { intro, build, drop, bridge, build2, drop2, outro, bars: from };
}

/**
 * A song while it is written: a grid of bars, a key, seeded choices, and parts that are added when they are needed.
 * The same seed makes the same song.
 */
export class Sketch {
    readonly rand: () => number;
    private readonly time: ReturnType<typeof grid<string>>;
    private readonly voices = new Map<string, { setup: PartSetup; lanes: Map<Lane["target"], Lane> }>();
    private readonly sung = new Map<string, { at: number; word: string }[]>();
    /** How late every second sixteenth is, as a share of a sixteenth. */
    swing = 0;

    constructor(
        readonly bpm: number,
        readonly key: Key,
        seed: number
    ) {
        this.time = grid<string>(bpm, []);
        this.rand = random(seed * 2654435761);
    }

    get step(): number {
        return this.time.step;
    }

    /** Seconds at a bar, which may be a fraction. */
    at(bar: number): number {
        return this.time.at(bar);
    }

    pick<T>(list: readonly T[]): T {
        return list[Math.floor(this.rand() * list.length)];
    }

    chance(share: number): boolean {
        return this.rand() < share;
    }

    /** Give a part its sound. The notes can be written before or after. */
    voice(name: string, setup: PartSetup): void {
        this.voices.set(name, {
            setup,
            lanes: new Map((setup.lanes ?? []).map((lane) => [lane.target, { ...lane, points: [...lane.points] }])),
        });
        this.time.notes[name] ??= [];
    }

    has(name: string): boolean {
        return this.voices.has(name);
    }

    /** Give several parts the sound they have in the palette. A part that has a sound keeps it. */
    use(...names: (keyof typeof PALETTE)[]): void {
        for (const name of names) {
            if (!this.has(name)) {
                this.voice(name, PALETTE[name]);
            }
        }
    }

    notes(name: string): Note[] {
        const notes = this.time.notes[name];

        if (!notes) {
            throw new Error(`The part ${name} has no sound yet`);
        }

        return notes;
    }

    put(name: string, bar: number, step: number, steps: number, midi: number, velocity = 104): void {
        this.notes(name);
        const late = step % 2 === 1 ? this.swing : 0;
        const human = 1 + (this.rand() - 0.5) * 0.07;
        this.time.put(name, bar, step + late, steps, midi, velocity * human);
    }

    /** One sung syllable. A singer reads its words in the order of the notes, so the two are written together. */
    sing(name: string, bar: number, step: number, steps: number, midi: number, word: string, velocity = 106): void {
        this.put(name, bar, step, steps, midi, velocity);
        const words = this.sung.get(name) ?? [];
        words.push({ at: this.notes(name)[this.notes(name).length - 1].at, word });
        this.sung.set(name, words);
    }

    /** A bar as text, one character per sixteenth: X loud, x normal, o soft, a dot is a rest. */
    line(
        name: string,
        bar: number,
        text: string,
        options: { midi?: number; steps?: number; velocity?: number } = {}
    ): void {
        const force: Record<string, number> = { X: 1, x: 0.8, o: 0.45 };
        [...text].forEach((character, step) => {
            if (force[character] !== undefined) {
                this.put(
                    name,
                    bar,
                    step,
                    options.steps ?? 1,
                    options.midi ?? 60,
                    force[character] * (options.velocity ?? 122)
                );
            }
        });
    }

    /** Breakpoints of a lane, in bars. Calls add up. */
    lane(name: string, target: Lane["target"], points: [number, number][], hold = false): void {
        const lanes = this.voices.get(name)?.lanes;

        if (!lanes) {
            throw new Error(`The part ${name} has no sound yet`);
        }

        const lane = lanes.get(target) ?? { target, points: [], ...(hold ? { hold } : {}) };
        lane.points.push(...points.map(([bar, value]): [number, number] => [this.at(bar), value]));
        lane.points.sort((a, b) => a[0] - b[0]);
        lanes.set(target, lane);
    }

    score(options: {
        key: string;
        title: string;
        bars: number;
        buses: Bus[];
        room: Room;
        lufs: number;
        /** Seconds the last sound may ring. */
        tail?: number;
    }): Score {
        const end = this.at(options.bars);
        const seconds = end + (options.tail ?? 5);
        // A duck may name a part that never plays, so such a part stays in the score.
        const strips = [...[...this.voices.values()].map(({ setup }) => setup), ...options.buses];
        const ducks = new Set(strips.flatMap((strip) => strip.effects?.duck?.by ?? []));
        const parts = [...this.voices].flatMap(([name, { setup, lanes }]) => {
            const notes = this.notes(name)
                .filter((note) => note.at < seconds - 0.05)
                .map((note) => ({ ...note, duration: Math.min(note.duration, seconds - note.at) }))
                .sort((a, b) => a.at - b.at);

            if (notes.length === 0 && !ducks.has(name)) {
                return [];
            }

            const words = [...(this.sung.get(name) ?? [])].sort((a, b) => a.at - b.at).map(({ word }) => word);
            const source =
                setup.source.kind === "singer" && words.length > 0 ? { ...setup.source, words } : setup.source;
            return [
                {
                    volume: 127,
                    ...setup,
                    source,
                    name,
                    notes,
                    ...(lanes.size > 0 ? { lanes: [...lanes.values()] } : {}),
                },
            ];
        });
        return scoreSchema.parse({
            key: options.key,
            title: options.title,
            bpm: this.bpm,
            seconds,
            end,
            parts,
            buses: options.buses,
            room: options.room,
            master: { lufs: options.lufs, peak: -1, limiter: true, clip: 2.5 },
        });
    }
}
