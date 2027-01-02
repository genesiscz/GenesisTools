import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { z } from "zod";
import { LANGUAGES } from "./cards";

/** One answer on the clock of the film. */
export const answerSchema = z.object({
    id: z.string(),
    asks: z.string(),
    truth: z.enum(["true", "lie"]),
    fromSec: z.number().min(0),
    toSec: z.number().positive(),
    /** The speaker did what the card said. */
    isAsCard: z.boolean(),
});
export type Answer = z.infer<typeof answerSchema>;
export const answersSchema = z.object({
    version: z.literal(1),
    language: z.enum(LANGUAGES),
    startedAt: z.string(),
    answers: z.array(answerSchema).min(1),
});
export type Answers = z.infer<typeof answersSchema>;

const ID = /^[\w-]+$/;
const root = (): string => toolDataDir("video", "readout-sets", "own");

/** All of one recording lies here: the film, the answers, its words and its values. To delete it is to delete this. */
export function folderOfFilm(id: string): string {
    if (!ID.test(id)) {
        throw new Error(`"${id}" is no name of a recording`);
    }

    return join(root(), id);
}

export const filmPath = (id: string): string => join(folderOfFilm(id), "film.mp4");
const answersPath = (id: string): string => join(folderOfFilm(id), "answers.json");
/** What was said, with the times of the words. A person orders it, because a transcription takes the whole Mac for minutes. */
export const wordsPath = (id: string): string => join(folderOfFilm(id), "words.json");
/** The passes that were read of it. */
export const passesPath = (id: string): string => join(folderOfFilm(id), "passes");
/** The tests of the meter on all recordings together. */
export const testsPath = (): string => join(root(), ".tests");

export function saveAnswers(id: string, answers: Answers): void {
    atomicWriteFileSync(answersPath(id), SafeJSON.stringify(answersSchema.parse(answers), null, 2));
}

export function loadAnswers(id: string): Answers | null {
    const path = answersPath(id);
    return existsSync(path) ? answersSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true })) : null;
}

export const megabytesOf = (id: string): number => Math.ceil(statSync(filmPath(id)).size / 1_000_000);

/** Newest first. */
export function listFilms(): string[] {
    return existsSync(root())
        ? readdirSync(root())
              .filter((id) => ID.test(id) && existsSync(answersPath(id)))
              .sort()
              .reverse()
        : [];
}

/** A recording takes some minutes. What is older and has no answers was cut off, and nobody was told that it is kept. */
const UNFINISHED_MS = 3_600_000;

export function forgetUnfinished(): void {
    for (const id of existsSync(root()) ? readdirSync(root()) : []) {
        const isOld = Date.now() - statSync(join(root(), id)).mtimeMs > UNFINISHED_MS;

        if (ID.test(id) && isOld && !existsSync(answersPath(id))) {
            forgetFilm(id);
        }
    }
}

export function forgetFilm(id: string): boolean {
    const folder = folderOfFilm(id);
    const isHere = existsSync(folder);
    rmSync(folder, { recursive: true, force: true });
    // Their numbers hold this recording too.
    rmSync(testsPath(), { recursive: true, force: true });
    return isHere;
}
