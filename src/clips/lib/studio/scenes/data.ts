import { z } from "zod";
import { COLORS } from "./actor";
import { ACTOR_IDS } from "./actors";
import { misfitsOf } from "./fits";
import { TIMES } from "./place";
import { PLACE_IDS } from "./places";

/** A scene as data: a place, who is there, what they do and how the camera sees it. A writer or a person fills it. */

/** Seconds since the shot began, or a word of the sentence: the same index as `fromWord`. */
export const whenSchema = z.union([
    z.number().min(0).max(20),
    z.object({ word: z.number().int().min(0).max(60) }).strict(),
]);
export type When = z.infer<typeof whenSchema>;

export const ACT_NAMES = [
    "appear",
    "leave",
    "go",
    "fall",
    "rise",
    "evaporate",
    "carry",
    "let-go",
    "push",
    "reach",
    "melt",
    "crumble",
    "split",
    "join",
    "grow",
    "shrink",
    "heavy",
    "rain",
    "shine",
    "scatter",
    "look",
    "surprise",
    "cheer",
    "sad",
    "sleep",
    "wave",
    "shake",
    "spin",
] as const;
export type ActName = (typeof ACT_NAMES)[number];

export const actSchema = z
    .object({
        do: z.enum(ACT_NAMES),
        at: whenSchema.default(0),
        /** A spot of the place or the id of another actor. */
        to: z.string().optional(),
        /** How long it takes, in seconds. Without it as long as such a thing takes. */
        for: z.number().min(0.2).max(10).optional(),
        /** grow and shrink: how many times as large. split, scatter: into how many. */
        by: z.number().min(0.1).max(12).optional(),
    })
    .strict();
export type Act = z.infer<typeof actSchema>;

export const actorSchema = z
    .object({
        id: z.string().min(1),
        is: z.enum(ACTOR_IDS),
        /** The spot of the place where he is at first. */
        at: z.string(),
        size: z.number().min(0.15).max(3).default(1),
        /** So many of them around the spot. */
        count: z.number().int().min(1).max(40).default(1),
        mood: z.enum(["calm", "happy", "strain", "bored", "scared", "sad"]).default("happy"),
        color: z.enum(COLORS).default("own"),
        /** A number that he shows: the floors of a tower, the percent of salt in a glass. A page has to say it. */
        amount: z.number().min(0).max(1000).nullable().default(null),
        acts: z.array(actSchema).max(6).default([]),
    })
    .strict();
export type SceneActor = z.infer<typeof actorSchema>;

export const labelSchema = z
    .object({
        /** One to four words, or a number with its unit. */
        text: z.string().min(1).max(40),
        /** The id of an actor or a spot. */
        on: z.string(),
        at: whenSchema.default(0.2),
        until: whenSchema.nullable().default(null),
        /** For a number or the one word that matters. */
        big: z.boolean().default(false),
    })
    .strict();
export type SceneLabel = z.infer<typeof labelSchema>;

export const MOVES = ["hold", "push", "pull", "pan", "dive", "rise", "enter"] as const;
export const cameraSchema = z
    .object({
        move: z.enum(MOVES).default("hold"),
        /** Where it goes: a spot or an actor. */
        to: z.string().nullable().default(null),
        /** Where a pan begins. */
        from: z.string().nullable().default(null),
        /** How near it ends: 1 is the plain picture, 1.4 near, 0.6 far. */
        zoom: z.number().min(0.4).max(2.2).nullable().default(null),
        /** When it starts. */
        at: whenSchema.nullable().default(null),
    })
    .strict();

export const SEEN_BOARDS = ["counter", "blocks", "cube", "ruler", "arrows", "source-line"] as const;

const plainValues = z.object({
    place: z.enum(PLACE_IDS),
    time: z.enum(TIMES).default("day"),
    weather: z.enum(["calm", "rain", "snow"]).default("calm"),
    camera: cameraSchema.default({ move: "hold", to: null, from: null, zoom: null, at: null }),
    /** With the camera "enter": the place inside. Actors whose spot is a spot of it are there. */
    into: z.enum(PLACE_IDS).nullable().default(null),
    /** Whoever comes later in the list stands in front. */
    actors: z.array(actorSchema).max(8).default([]),
    labels: z.array(labelSchema).max(4).default([]),
    /** One of the plain drawings, in front of the place: a number that counts up, a ruler, the last words with the sources. */
    board: z
        .object({
            drawing: z.enum(SEEN_BOARDS),
            values: z.record(z.string(), z.unknown()),
        })
        .strict()
        .nullable()
        .default(null),
});
export type SceneValues = z.infer<typeof plainValues>;

/** Every door refuses a scene with a name that nobody has, so nothing is drawn at a wrong place in silence. */
export const sceneValues = plainValues.superRefine((values, context) => {
    for (const { path, message } of misfitsOf(values)) {
        context.addIssue({ code: "custom", path, message });
    }
});
