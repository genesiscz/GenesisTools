import { existsSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { readJsonFile } from "../json-file";
import { clipsDir } from "../paths";

/** A place of the game. `everySec`: what stands there is gone in a few seconds, so it is read that often. */
const box = z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
    everySec: z.number().min(2).optional(),
    /** Read that often only around his strongest reactions, because a whole night would be gigabytes. */
    beside: z.literal("reactions").optional(),
});
/** A string is compared loosely, a fifth of the letters may be misread; a pattern is read as it is written. */
const text = z.union([z.string(), z.object({ pattern: z.string() })]);

/** An event without what stands in for a missing field, so that a person's file says only what it names. */
const eventFields = {
    id: z.string(),
    title: z.string(),
    noun: z.string(),
    phrase: z.string(),
    none: z.string(),
    zone: z.string(),
    /** How strong a moment it is, 0..1. */
    score: z.number(),
    say: z.string(),
    /** How many seconds before and after the event a clip needs. */
    leadSec: z.number(),
    tailSec: z.number(),
    /** Ids of effects that suit it, best first. */
    suits: z.array(z.string()),
    /** "text" reads the words of the zone; "number" reads a number there and answers its jumps. */
    reads: z.enum(["text", "number"]),
    /** The smallest change of a number that says something. */
    leastChange: z.number().optional(),
    /** By language of the game client. */
    texts: z.record(z.string(), z.array(text)),
    /** True: its words and signals say how something ended, so a clip can stop there. */
    ends: z.boolean(),
    /** Why it is off until a person switches it on: it was not right often enough, or nobody has seen it. */
    off: z.string().optional(),
};
const eventSchema = z.object({
    ...eventFields,
    reads: eventFields.reads.default("text"),
    texts: eventFields.texts.default({}),
    ends: eventFields.ends.default(false),
});

export const gameDataSchema = z.object({
    title: z.string(),
    /** The names that the sites give the category, as they write them. */
    categories: z.array(z.string()),
    zones: z.record(z.string(), box),
    events: z.array(eventSchema),
    /** Effects for the signals that every streamer has, when this is the game. */
    suits: z.record(z.string(), z.array(z.string())).default({}),
    /** What a person has to know before a clip of this game goes out. `when` is the id of the signal that shows it. */
    warns: z.array(z.object({ id: z.string(), when: z.string(), say: z.string() })).default([]),
    chatWords: z.record(z.enum(["laugh", "shock", "hype", "clip"]), z.array(z.string())).optional(),
});

export type GameData = z.infer<typeof gameDataSchema>;
export type GameEventData = GameData["events"][number];

/** What a person changed: any part of the data, and of one event only the fields that differ. */
const overrideSchema = z.object({
    categories: z.array(z.string()).optional(),
    zones: z.record(z.string(), box).optional(),
    events: z.array(z.object(eventFields).partial().extend({ id: z.string() })).optional(),
    suits: z.record(z.string(), z.array(z.string())).optional(),
});

export const overridePath = (game: string) => join(clipsDir("games"), `${game}.json`);

/** The data of a game with what the person wrote over it. A file that cannot be read changes nothing. */
export function gameData(game: string, base: unknown): GameData {
    const data = gameDataSchema.parse(base);
    const path = overridePath(game);

    if (!existsSync(path)) {
        return data;
    }

    let own: z.infer<typeof overrideSchema> | undefined;

    try {
        own = readJsonFile(path, overrideSchema);
    } catch (error) {
        logger.warn({ error, game, path }, "The own data of a game was not read");
        return data;
    }

    if (!own) {
        return data;
    }

    return {
        ...data,
        categories: own.categories ?? data.categories,
        zones: { ...data.zones, ...own.zones },
        suits: { ...data.suits, ...own.suits },
        events: data.events.map((event) => ({ ...event, ...own.events?.find(({ id }) => id === event.id) })),
    };
}
