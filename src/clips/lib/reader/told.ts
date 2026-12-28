import { existsSync } from "node:fs";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../json-file";
import { type Told, toldSchema } from "./reader-check";

/**
 * Beside the movie of a clip: the story that a reader found, on the clock of the movie. Its times have the usual names,
 * so they move with the clip when more of the recording is loaded (trim.ts).
 */
const toldFileSchema = toldSchema.extend({ version: z.literal(1) });

export const toldPathFor = (movie: string) => `${movie}.told.json`;

export const readTold = (movie: string): Told | null =>
    (existsSync(toldPathFor(movie)) && readJsonFile(toldPathFor(movie), toldFileSchema)) || null;

const round = (sec: number) => Math.round(sec * 100) / 100;

/** The same story on the clock of a clip. Parts that the clip does not hold whole tell nothing. */
export function onClipClock(told: Told, { fromSec, toSec }: { fromSec: number; toSec: number }): Told {
    const parts = told.parts.map((part) => ({
        ...part,
        fromSec: round(Math.max(0, part.fromSec - fromSec)),
        toSec: round(Math.min(toSec - fromSec, part.toSec - fromSec)),
    }));
    return {
        ...told,
        quoteSec: round(told.quoteSec - fromSec),
        parts: parts.every((part) => part.toSec - part.fromSec >= 1) ? parts : [],
    };
}

export function saveTold(movie: string, told: Told): void {
    writeJsonFile(toldPathFor(movie), toldFileSchema, { version: 1, ...told });
}
