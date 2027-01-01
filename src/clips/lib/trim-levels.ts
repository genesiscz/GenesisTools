import { z } from "zod";
import type { Levels } from "./cut-edges";
import { readJsonFile, writeJsonFile } from "./json-file";
import { soundLevels } from "./loudness";
import { holesStamp, movieHoles } from "./movie-holes";
import { movieMark, unlessRefused } from "./movie-mark";

const levelsSchema = z.object({
    version: z.literal(1),
    /** The size and the time of the movie that was heard (movie-mark.ts); absent in an older file, which is heard again. */
    mark: z.string().optional(),
    stepSec: z.number(),
    /** The holes that the movie had when it was heard: levels without it ran on over them. */
    input: z.string().optional(),
    db: z.array(z.number()),
});
const LEVEL_STEP_SEC = 0.1;

export const levelsPathFor = (movie: string) => `${movie}.levels.json`;

/** The levels as they are saved, also for a movie that is gone. */
export function savedLevels(movie: string): z.infer<typeof levelsSchema> | undefined {
    const saved = readJsonFile(levelsPathFor(movie), levelsSchema);
    return saved?.input === holesStamp(movie) ? saved : undefined;
}

/** How loud the clip is, ten times a second. It is heard once and saved beside the movie. */
export async function levelsOf(movie: string, signal?: AbortSignal): Promise<Levels> {
    const mark = movieMark(movie) ?? undefined;
    await movieHoles(movie, signal);
    const saved = savedLevels(movie);

    if (saved && saved.mark === mark) {
        return { fromSec: 0, ...saved };
    }

    const db = await unlessRefused("levels", movie, () =>
        soundLevels({ path: movie, windowSec: LEVEL_STEP_SEC, signal })
    );
    const next = { version: 1 as const, mark, stepSec: LEVEL_STEP_SEC, input: holesStamp(movie), db };
    return { fromSec: 0, ...writeJsonFile(levelsPathFor(movie), levelsSchema, next) };
}
