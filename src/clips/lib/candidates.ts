import { existsSync, readdirSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { dangerSchema } from "./danger";
import { changeJsonFile, readJsonFile } from "./json-file";
import { readMomentModel, saveMomentModel } from "./moment-learn";
import { levelOfSaved, momentLevelSchema, UNRATED } from "./moment-level";
import { candidatesPath, clipsDir } from "./paths";
import { toldSchema } from "./reader/reader-check";
import { WORDS_FROM } from "./reader/words-from";
import { inTrueWords, whySchema } from "./reasons";
import { madeFromChat } from "./recording";
import { personOf } from "./same-person";

/** 2: a viewer's Twitch clip stands where it starts; before, it stood where it ends. */
const log = logger.child({ component: "clips:candidates" });

export const PLACES_VERSION = 2;

export const CANDIDATE_STATES = ["new", "kept", "dropped"] as const;
/** What a person reads for each state: the only place on this side that says it. */
export const CANDIDATE_STATE_WORDS: Record<(typeof CANDIDATE_STATES)[number], string> = {
    new: "to decide",
    kept: "kept",
    dropped: "dropped",
};

/** A moment of a whole recording that a person may keep. Nothing is cut or published without a click. */
export const candidateSchema = z.object({
    id: z.string(),
    vodUrl: z.string(),
    fromSec: z.number().nonnegative(),
    toSec: z.number().positive(),
    score: z.number(),
    /** Sentences for the person: "14 people laughed in chat, against 2 usually". */
    reasons: z.array(z.string()),
    /** The parts of the score with their numbers. Empty in files before 2026-12-28. */
    why: z.array(whySchema).default([]),
    /** The second it is about, and what kind of moment it is; a candidate of an older run names neither. */
    peakSec: z.number().optional(),
    kind: z.string().optional(),
    /** What most viewers cut out of it, when some made a clip of it: they know where the joke is over. */
    clipped: z.object({ fromSec: z.number(), toSec: z.number() }).optional(),
    /** So much stands around the peak, because a person chose it for this kind of moment. */
    around: z.object({ beforeSec: z.number(), afterSec: z.number() }).optional(),
    /** What the most seen of those clips is called. */
    title: z.string().optional(),
    /** The story that a reader found in the words: the sentence that carries it, a hook, and the parts that tell it short. */
    told: toldSchema.optional(),
    /** What a person calls it: "spike 4". It stays with this moment, whatever a later look finds. */
    number: z.number().int().positive().optional(),
    state: z.enum(CANDIDATE_STATES),
    /** How good it is (moment-level.ts). Missing in files before 2027-01-02: the loader fills it. */
    level: momentLevelSchema.default(UNRATED),
    /** A word that can get the channel punished (danger.ts); null when nothing was found. */
    danger: dangerSchema.nullable().default(null),
});
export type Candidate = z.infer<typeof candidateSchema>;

export const candidatesFileSchema = z.object({
    version: z.literal(1),
    vod: z.object({
        id: z.string(),
        url: z.string(),
        site: z.enum(["twitch", "kick", "youtube"]),
        title: z.string(),
        streamer: z.string().nullable(),
        durationSec: z.number().positive(),
        chat: z.string().nullable(),
    }),
    foundAt: z.string(),
    /** The highest number that was ever given, so that no other moment gets the number of one that is gone. */
    lastNumber: z.number().int().nonnegative().optional(),
    /** The state of the chat file the moments were rated with (`chatStamp`); missing in files before 2026-12-28. */
    chatStamp: z.string().nullable().optional(),
    ...madeFromChat,
    /** Where the words of the recording come from, or what a transcription would take; missing when nobody looked. */
    words: z
        .object({ from: z.enum(WORDS_FROM).nullable(), say: z.string(), workSec: z.number().nullable() })
        .optional(),
    /** `PLACES_VERSION` when the file was found; missing in files before 2026-12-28. */
    placesVersion: z.number().optional(),
    candidates: z.array(candidateSchema),
});
export type CandidatesFile = z.infer<typeof candidatesFileSchema>;

/** Gives a number to every moment that has none, in the order of the list; one that has a number keeps it. */
function numbered(file: CandidatesFile, given = 0): CandidatesFile {
    let last = Math.max(given, file.lastNumber ?? 0, ...file.candidates.map((candidate) => candidate.number ?? 0));
    const open = file.candidates.filter((candidate) => candidate.number === undefined);
    const numbers = new Map(open.map((candidate) => [candidate.id, ++last]));
    const model = readMomentModel();
    return {
        ...file,
        lastNumber: last,
        candidates: file.candidates.map((candidate) => ({
            ...inTrueWords(candidate),
            level: levelOfSaved(candidate, model),
            number: candidate.number ?? numbers.get(candidate.id),
        })),
    };
}

/**
 * True when Twitch clips may stand at their ends in a saved file, so it is made again. The old file stays readable,
 * because what a person kept or dropped is taken over from it.
 */
export function hasOldPlaces({ site, placesVersion }: { site: string; placesVersion?: number }): boolean {
    return site === "twitch" && placesVersion !== PLACES_VERSION;
}

/**
 * A moment of a file with old places, moved to where it really is: by the length of the viewers' clip, once, so that
 * what a person decided about it still overlaps the moment that is found again. A moment that the chat opened only
 * carries the clip's place, so only that moves.
 */
export function movedToClipStart(candidate: Candidate): Candidate {
    const { clipped } = candidate;

    if (!clipped) {
        return candidate;
    }

    const late = clipped.toSec - clipped.fromSec;
    const earlier = (sec: number) => Math.max(0, sec - late);
    const moved = { ...candidate, clipped: { fromSec: earlier(clipped.fromSec), toSec: earlier(clipped.toSec) } };

    if (candidate.kind !== "clipped") {
        return moved;
    }

    return {
        ...moved,
        fromSec: earlier(candidate.fromSec),
        toSec: earlier(candidate.toSec),
        peakSec: candidate.peakSec === undefined ? undefined : earlier(candidate.peakSec),
    };
}

export function readCandidates(vodId: string): CandidatesFile | undefined {
    const file = readJsonFile(candidatesPath(vodId), candidatesFileSchema);
    return file ? numbered({ ...file, vod: { ...file.vod, streamer: personOf(file.vod.streamer) } }) : undefined;
}

/** Changes the saved moments of a recording as one step, and gives each new one its number. */
export function changeCandidates(
    vodId: string,
    change: (now: CandidatesFile | undefined) => CandidatesFile
): CandidatesFile {
    return changeJsonFile(candidatesPath(vodId), candidatesFileSchema, (saved) => {
        const now = saved && numbered(saved);
        return numbered(change(now), now?.lastNumber);
    });
}

/** Learns again from every level that a person gave, in all recordings. */
export function relearnMoments(): void {
    const dir = clipsDir("vods");
    const all = (existsSync(dir) ? readdirSync(dir) : []).flatMap((vodId) => {
        try {
            return readCandidates(vodId)?.candidates ?? [];
        } catch (error) {
            log.warn({ error, vodId }, "the moments of a recording cannot be read, so they teach nothing");
            return [];
        }
    });

    try {
        saveMomentModel(all);
    } catch (error) {
        // The decision is saved already: a model that cannot be written must not make it look failed.
        log.warn({ error }, "the moment model cannot be saved, so the moments teach nothing new yet");
    }
}

/** Puts a whole list in the place of the saved one. */
export const saveCandidates = (file: z.input<typeof candidatesFileSchema>): CandidatesFile =>
    changeCandidates(file.vod.id, (now) => {
        const next = candidatesFileSchema.parse(file);
        // A list that was made without numbers must not take the number from a moment that has one.
        const numbers = new Map(now?.candidates.map((candidate) => [candidate.id, candidate.number]));
        return {
            ...next,
            candidates: next.candidates.map((candidate) => ({
                ...candidate,
                number: candidate.number ?? numbers.get(candidate.id),
            })),
        };
    });
