/** Half a second: the step of every number that is read over a whole recording. */
export const STEP_SEC = 0.5;

/** Read by our own code from the sound (GenesisKitVideo/Measure/SoundMeasures.swift). */
const SOUND_COLUMNS = [
    "db",
    "peakDb",
    "onset",
    "pitch",
    "pitchTop",
    "voiced",
    "bright",
    "tilt",
    "syllables",
    "again",
    "againSec",
] as const;
/** Heard by Apple's sound classifier in windows of 1.5 s, 0..1 (GenesisKitVideo/Measure/ListenPass.swift). */
const CLASS_COLUMNS = [
    "laughter",
    "scream",
    "shouting",
    "gasp",
    "sigh",
    "crying",
    "cheer",
    "babble",
    "speech",
    "singing",
    "music",
    "bang",
    "knock",
    "cough",
] as const;
/** Seen in the smallest picture of the recording (GenesisKitVideo/Measure/PictureMeasures.swift). */
const GLANCE_COLUMNS = ["light", "dark", "white", "color", "change", "cuts"] as const;

export const COLUMNS = [...SOUND_COLUMNS, ...CLASS_COLUMNS, ...GLANCE_COLUMNS] as const;
export type Column = (typeof COLUMNS)[number];
/** What is read of the look of a zone, over the whole recording. */
export type ZoneColumn = "light" | "dark" | "white" | "color";

const WINDOWED = new Set<string>(CLASS_COLUMNS);
/** The middle of a window of the classifier is its time, and a value stands for the half second that starts there. */
const WINDOW_LEAD_SEC = 0.5;

/** One number over a part of the recording, as the app answers it. */
export interface Track {
    name: string;
    /** Seconds from the start of the part. */
    fromSec: number;
    stepSec: number;
    values: ReadonlyArray<number | null>;
}

export interface TrackPiece {
    fromSec: number;
    toSec: number;
    tracks: readonly Track[];
}

/** The numbers of a whole recording, one value per half second and column. */
export class Tracks {
    readonly stepSec = STEP_SEC;
    readonly length: number;
    private readonly columns = new Map<string, Float64Array>();
    private readonly none: Float64Array;

    constructor(durationSec: number, pieces: readonly TrackPiece[]) {
        this.length = Math.ceil(durationSec / STEP_SEC);
        this.none = new Float64Array(this.length).fill(Number.NaN);

        for (const piece of pieces) {
            for (const track of piece.tracks) {
                const column = this.columns.get(track.name) ?? this.none.slice();
                this.columns.set(track.name, column);
                const lead = WINDOWED.has(track.name) ? WINDOW_LEAD_SEC : 0;

                for (const [i, value] of track.values.entries()) {
                    const index = Math.round((piece.fromSec + track.fromSec + lead + i * track.stepSec) / STEP_SEC);

                    if (value !== null && index >= 0 && index < this.length) {
                        column[index] = value;
                    }
                }
            }
        }
    }

    has(name: Column): boolean {
        return this.columns.has(name);
    }

    /** One value per half second; NaN where nothing was read. */
    column(name: Column): Float64Array {
        return this.columns.get(name) ?? this.none;
    }

    /** The look of a zone of the game. */
    zone(zoneId: string, name: ZoneColumn): Float64Array {
        return this.columns.get(`zone.${zoneId}.${name}`) ?? this.none;
    }

    /** Whether the pass looked at this zone, or listened for this sound, at all. */
    hasZone(zoneId: string): boolean {
        return this.columns.has(`zone.${zoneId}.light`);
    }

    hasKnown(soundId: string): boolean {
        return this.columns.has(`known.${soundId}`);
    }

    /** How well a known sound fits, 0..1. */
    known(soundId: string): Float64Array {
        return this.columns.get(`known.${soundId}`) ?? this.none;
    }

    step(sec: number): number {
        return Math.min(this.length, Math.max(0, Math.round(sec / STEP_SEC)));
    }

    /** The share of the recording in which this column has values. */
    covered(name: Column): number {
        const values = this.column(name);
        return values.reduce((count, value) => count + (Number.isNaN(value) ? 0 : 1), 0) / Math.max(1, this.length);
    }
}
