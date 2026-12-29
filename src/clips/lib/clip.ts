import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { decisionSchema } from "./decision";
import { changeJsonFile, type ReadRow, readEach, readJsonFile } from "./json-file";
import { clipDir, clipsDir, faceOfPath } from "./paths";
import { trueWhy, whySchema } from "./reasons";
import { personOf } from "./same-person";

/** Where a stretch of the clip's movie comes from. One movie, one table: the editor and the sensors see one file. */
export const pieceSchema = z.object({
    /** The recording's id, or null for a file. */
    recording: z.string().nullable(),
    fromSec: z.number().nonnegative(),
    toSec: z.number().positive(),
    /** Where the piece starts in the movie. */
    atSec: z.number().nonnegative(),
});

/** Every field has a default, so a clip of before 2026-12-28 reads as it is. */
const clipAdditions = {
    /** "studio" names the video of the Studio that rendered it; from here on it is a clip like all others. */
    origin: z
        .discriminatedUnion("kind", [
            z.object({ kind: z.literal("moment"), momentId: z.string() }),
            z.object({ kind: z.literal("pieces") }),
            z.object({ kind: z.literal("studio"), video: z.string() }),
            /** The whole of a compilation (compilation/build.ts). An older app cannot read such a clip. */
            z.object({ kind: z.literal("compilation"), compilation: z.string() }),
            z.object({ kind: z.literal("file") }),
        ])
        .nullable()
        .default(null),
    /** Empty: one piece, the one of "source". */
    pieces: z.array(pieceSchema).default([]),
    decision: decisionSchema.nullable().default(null),
    /** Why this clip was made. The moments of its recording can change later, and this stays. */
    why: z.array(whySchema).default([]),
    /** The voices that a program made and that were heard in the movie when it was taken in. Their terms go with it. */
    voices: z.array(z.object({ provider: z.string(), model: z.string(), name: z.string() })).default([]),
    /** The viewer whose clip this movie is, as the site names him. A clip cut from a recording asks clipper.ts. */
    clippedBy: z.string().nullable().default(null),
    /** The game that the site names for that clip. One cut from a recording asks the chapters of the recording. */
    game: z.string().nullable().default(null),
    /** What a person said about the cut-out head. "poster": not this face. "cutout": show it, also when the check held it back. */
    cover: z.enum(["auto", "poster", "cutout"]).default("auto"),
};

/** One cut moment: `clips/<id>/clip.json`, with its movie, transcript, facts, proposals and edit in the same folder. */
export const clipSchema = z.object({
    version: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    title: z.string(),
    /** The slug of the streamer's profile, or null when the source names nobody we know. */
    streamer: z.string().nullable(),
    language: z.string().nullable(),
    movie: z.string(),
    durationSec: z.number().positive(),
    source: z.object({
        site: z.enum(["twitch", "kick", "youtube", "file"]),
        url: z.string().nullable(),
        /** Where the clip starts and ends in the whole recording. */
        fromSec: z.number().nonnegative(),
        toSec: z.number().positive(),
        /** When the recording started, on the clock of the world; null when the site does not say it. */
        startedAt: z.string().nullable().default(null),
        /** The chat of the whole recording as `tools video … download-chat` saves it. Its `offsetSec` counts from the recording's start. */
        chat: z.string().nullable(),
    }),
    candidateId: z.string().nullable(),
    createdAt: z.string(),
    ...clipAdditions,
});
export type Clip = z.infer<typeof clipSchema>;
export type ClipInput = z.input<typeof clipSchema>;

const clipPath = (id: string) => join(clipDir(id), "clip.json");

export function readClip(id: string): Clip {
    const path = clipPath(id);
    const clip = readJsonFile(path, clipSchema);

    if (!clip) {
        throw new Error(`No clip ${id}: ${path} is missing`);
    }

    // Only a clip from a folder of viewers' clips knew whose each of them was.
    return {
        ...clip,
        streamer: personOf(clip.streamer),
        movie: movieOf(clip.movie, dirname(path)),
        why: clip.candidateId === null ? clip.why : clip.why.map(trueWhy),
    };
}

/** The clip as its file has it, also when its movie is gone. Null: there is no such clip. */
export const knownClip = (id: string): Clip | null => (existsSync(clipPath(id)) ? readClip(id) : null);

/** What a person reads about a clip that cannot be played any more, or null. Its edit and its words are still there. */
export const movieGone = ({ movie }: Pick<Clip, "movie">): string | null =>
    existsSync(movie) ? null : "The movie of this clip was moved or deleted.";

/** A clip whose folder was renamed or copied by hand still has its movie beside it. */
function movieOf(movie: string, folder: string): string {
    const beside = join(folder, basename(movie));
    return !existsSync(movie) && existsSync(beside) ? beside : movie;
}

/** Saves a clip that was just made. One that is made again keeps every key that the new one does not name: the decision. */
export function saveClip(clip: ClipInput): Clip {
    return changeJsonFile(clipPath(clip.id), clipSchema, (now) => ({ ...now, ...clip }));
}

/** Changes a saved clip as one step; every key that the change leaves out stays. */
export function changeClip(id: string, change: (now: Clip) => Partial<Clip>): Clip {
    return changeJsonFile(clipPath(id), clipSchema, (now) => {
        if (!now) {
            throw new Error(`No clip ${id}: ${clipPath(id)} is missing`);
        }

        return { ...now, ...change(now) };
    });
}

/** Every clip folder: its clip, or why it cannot be read. */
export function clipRows(): ReadRow<Clip>[] {
    const root = clipsDir("clips");
    const ids = existsSync(root) ? readdirSync(root).filter((id) => existsSync(clipPath(id))) : [];
    return readEach(ids.map(clipPath), (path) => readClip(basename(dirname(path))));
}

/** The clips that this version can read, the newest first. */
export function listClips(): Clip[] {
    return clipRows()
        .flatMap((row) => {
            if (row.ok) {
                return [row.value];
            }

            logger.warn({ path: row.path, why: row.why }, "[clips] a clip.json does not read");
            return [];
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The clip a movie belongs to, for a command that is given the movie's path. */
/** The clip of a movie, or of its edit in another shape. */
export function clipOfMovie(movie: string): Clip | undefined {
    const face = faceOfPath(movie);
    return face ? (knownClip(face.clipId) ?? undefined) : listClips().find((clip) => clip.movie === movie);
}

/** The movie that a clip shows: the path itself, or for its edit in another shape the movie of the clip. */
export const movieBehind = (path: string): string => (faceOfPath(path) && clipOfMovie(path)?.movie) || path;
