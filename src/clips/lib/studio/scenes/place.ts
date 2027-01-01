import type { SKRSContext2D } from "@napi-rs/canvas";
import type { Box } from "./brush";
import type { Point, Size } from "./view";

export const TIMES = ["day", "sunset", "night"] as const;
export type Time = (typeof TIMES)[number];

/** A named spot of a place, where an actor can be. */
export interface Spot extends Point {
    /** What one sees there, for the writer: "on the water, left". */
    says: string;
    /** Its actor stands on the ground there; otherwise the middle of the actor is there. */
    stands?: boolean;
    /** It goes up and down with the water. */
    floats?: boolean;
    /** How large things are there, against the front. */
    scale?: number;
    /** The layer it belongs to, 1 is the front. */
    depth?: number;
    /** Something of the place stands in front of it, as the edge of the water. */
    behind?: boolean;
}

/** What a layer needs to paint itself. */
export interface Air {
    /** Seconds, with an own start for each shot, so that two shots of a place do not begin with the same wave. */
    at: number;
    time: Time;
    box: Box;
    size: Size;
    /** The row of the picture where a height of another layer is now, so that a wash ends where the next one covers it. */
    row(y: number, depth: number): number;
    /** A place has a sun and a moon of its own, unless an actor plays it. */
    has(actor: string): boolean;
}

export interface Layer {
    depth: number;
    /** Nothing in it moves and the camera does not reach it, so it is painted once for a shot. Its depth is 0. */
    isStill?: true;
    paint(context: SKRSContext2D, air: Air): void;
}

/** One place is one file with one class: a world of layers with named spots. */
export abstract class Place {
    abstract readonly id: string;
    /** For the writer: what is seen and what it is good for. */
    abstract readonly about: string;
    abstract readonly spots: Readonly<Record<string, Spot>>;
    /** How far the middle of the camera goes up and down. Below its lowest picture there is nothing to see. */
    abstract readonly reach: { top: number; bottom: number };
    /** The height at which rain and what falls out of a cloud ends. */
    readonly rainsTo: number = 1900;
    /** From behind to the actors. */
    abstract readonly back: readonly Layer[];
    /** Between the actors that are behind something and those that are not. */
    readonly middle: readonly Layer[] = [];
    /** In front of everybody. */
    readonly front: readonly Layer[] = [];
    /** The times of day that change this place. The first one is the usual. */
    readonly times: readonly Time[] = TIMES;

    /** How much higher or lower the water is there now. */
    swell(_x: number, _at: number): number {
        return 0;
    }

    /** The way between two spots when it is no straight line, as a river. */
    way(_from: string, _to: string): readonly Point[] | null {
        return null;
    }
}
