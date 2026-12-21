import type { ScaleName } from "../theory";
import type { Bus, Room } from "../types";
import type { Plan, Sketch } from "./sketch";

/** What a style decides about the desk after it wrote the notes. */
export interface Mix {
    buses: Bus[];
    room: Room;
    /** Loudness of the master. */
    lufs: number;
}

/** One kind of drum and bass. A new one is a file in `styles/` and a row in the table of `index.ts`. */
export interface Style {
    /** One line for a person who chooses. */
    about: string;
    bpm: number;
    scale: ScaleName;
    /** Keys whose root a club system plays well. */
    keys: string[];
    titles: string[];
    compose(song: Sketch, plan: Plan): Mix;
}
