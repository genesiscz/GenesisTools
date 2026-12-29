import { logger } from "@genesiscz/utils/logger";
import { holePlaces, holesOf, type MediaHole, missingSec } from "@genesiscz/utils/video/holes";
import { z } from "zod";
import { readCacheFile, writeJsonFile } from "./json-file";
import { movieMark, unlessRefused } from "./movie-mark";

const VERSION = 2;
export const WITH_HOLES = "holes";
const holesSchema = z.object({
    version: z.literal(VERSION),
    /** The size and the time of the movie that was read (movie-mark.ts); another movie is read again. */
    mark: z.string(),
    holes: z.array(z.object({ kind: z.enum(["picture", "sound"]), fromSec: z.number(), toSec: z.number() })),
});

export const holesPathFor = (movie: string) => `${movie}.holes.json`;

/** The parts that this movie lacks. Undefined: nobody read it yet, or another movie stands there now. */
export function knownHoles(movie: string): MediaHole[] | undefined {
    const saved = readCacheFile(holesPathFor(movie), holesSchema, VERSION);
    return saved && saved.mark === movieMark(movie) ? saved.holes : undefined;
}

/**
 * The parts that this movie lacks. The times of its packets are read once and the answer is saved beside it. A file that
 * does not read has none here: whoever plays it says what is wrong with it.
 */
export async function movieHoles(movie: string, signal?: AbortSignal): Promise<MediaHole[]> {
    const known = knownHoles(movie);

    if (known) {
        return known;
    }

    const mark = movieMark(movie) ?? "";
    let holes: MediaHole[];

    try {
        holes = await unlessRefused("holes", movie, () => holesOf(movie, { signal }));
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, movie }, "[clips] nobody knows whether this movie has holes");
        return [];
    }

    return writeJsonFile(holesPathFor(movie), holesSchema, { version: VERSION, mark, holes }).holes;
}

/**
 * For what is made of a movie and saved: it differs when the movie has holes. Before 2026-12-28 everything that listens
 * heard such a sound pushed together, and a movie that is loaded again has other seconds in the place of a hole.
 */
export const holesStamp = (movie: string): string | undefined => (knownHoles(movie)?.length ? WITH_HOLES : undefined);

const isSound = ({ kind }: MediaHole) => kind === "sound";

/**
 * The holes that a person hears of. A site gives a steady picture, so each gap of it is a loss. A file from this Mac can
 * be a screen recording, which has no new picture while nothing moves and may have no sound at its end: there only a
 * gap inside the sound is a loss.
 */
export function lostParts(holes: readonly MediaHole[], { site, lengthSec }: { site: string; lengthSec: number }) {
    return site === "file"
        ? holes.filter((hole) => isSound(hole) && hole.fromSec > 0 && hole.toSec < lengthSec - 0.1)
        : [...holes];
}

/** "This file has 4 holes, 3.9 s are missing." */
export function sayLost(holes: readonly MediaHole[]): string {
    const places = holePlaces(holes).length;
    return `This file has ${places === 1 ? "a hole" : `${places} holes`}, ${missingSec(holes).toFixed(1)} s are missing.`;
}
