import type { SKRSContext2D } from "@napi-rs/canvas";
import type { Mood } from "../paint/figures";
import type { Box } from "./brush";
import type { Arms } from "./limbs";
import type { Time } from "./place";

export const COLORS = ["own", "white", "red", "orange", "yellow", "green", "blue", "violet", "rainbow"] as const;
export type OwnColor = (typeof COLORS)[number];
export const TINTS: Record<Exclude<OwnColor, "own" | "rainbow">, string> = {
    white: "#ffffff",
    red: "#ff4d4d",
    orange: "#ff9a3d",
    yellow: "#ffd84a",
    green: "#4fd07a",
    blue: "#3d8bff",
    violet: "#9a6bff",
};
export const RAINBOW = ["#ff4d4d", "#ff9a3d", "#ffe14a", "#4fd07a", "#3d8bff", "#9a6bff"] as const;

/** How an actor is at one moment, beside where he is. */
export interface Pose {
    /** Seconds, with an own start for each actor. */
    at: number;
    seed: number;
    time: Time;
    mood: Mood;
    look: { x: number; y: number };
    shut: boolean;
    arms: Arms;
    /** 1: he looks and pushes to the right. */
    facing: 1 | -1;
    /** The way that he has gone, for the feet; null while he stands. */
    walked: number | null;
    /** 0..1: how much of him has melted, how strongly he shines, how hard he works. */
    melt: number;
    shine: number;
    strain: number;
    color: OwnColor;
    /** A number that the actor shows: the floors of a building, the share of salt in a jar. */
    amount: number | null;
    /** 0..1: how much of it is built up. */
    grown: number;
    /** How large he is in the picture, so that a small one leaves out what nobody sees. */
    scale: number;
}

/** One kind of actor is one file with one class. He is painted around his middle at 0, 0. */
export abstract class Actor {
    abstract readonly id: string;
    /** For the writer. */
    abstract readonly about: string;
    /** His body at size 1. */
    abstract readonly body: Box;
    /** Where his face is, or null when he has none. */
    abstract readonly face: Box | null;
    /** How large he is at size 1 against his own units. The small ones play large, so that a phone shows their faces. */
    readonly plays: number = 1;
    /** Where he is on the ground his feet are there. A layer has none: its upper edge is always at its spot. */
    readonly hasFeet: boolean = true;
    /** What his `amount` is, for those who show a number. */
    readonly amountIs: string | null = null;
    /** The colors that change him; without any he has only his own. */
    readonly colors: readonly OwnColor[] = [];
    abstract paint(context: SKRSContext2D, pose: Pose): void;
}

/** A face as a box, from its middle and the width of one eye. */
export const faceBox = (x: number, y: number, size: number): Box => ({
    left: x - size * 1.25,
    right: x + size * 1.25,
    top: y - size * 0.75,
    bottom: y + size * 1.15,
});

/** Cheeks make a face warm. */
export function cheeks(context: SKRSContext2D, x: number, y: number, size: number, color = "#ff8f9f"): void {
    context.fillStyle = `${color}a0`;
    context.beginPath();

    for (const side of [-1, 1]) {
        context.moveTo(x + side * size * 1.35 + size * 0.3, y + size * 0.62);
        context.ellipse(x + side * size * 1.35, y + size * 0.62, size * 0.3, size * 0.19, 0, 0, 7);
    }

    context.fill();
}
