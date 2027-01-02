import { z } from "zod";
import { CLIP_PLATFORMS } from "./channels";
import { dangerSchema } from "./danger";
import { REASONS, whySchema } from "./reasons";

/** One clip as every page draws it: Today, Clips, a recording, a streamer. No colour, no sign and no place on a page. */

export const CLIP_STAGES = ["new", "kept", "dropped", "planned", "out"] as const;

/** Something to look at before the clip goes out. */
export const clipWarningSchema = z.object({
    /** What warns, for a sign: "music-warning". */
    kind: z.string(),
    /** For a card: "8 s of music". */
    short: z.string(),
    /** The whole sentence. */
    say: z.string(),
    /** Its second in `preview`, else in the clip's own movie. Null: it is about all of it. */
    atSec: z.number().nullable().default(null),
});

/** The cut-out head of the streamer in this clip, or null when there is none that is good enough. */
export const clipCoverSchema = z.object({
    person: z.string(),
    /** Where the head stands in that picture, 0..1. */
    head: z.object({ x: z.number(), y: z.number(), width: z.number() }),
    quality: z.number().min(0).max(1),
    movie: z.string().nullable(),
    game: z.string().nullable(),
    gameMovie: z.string().nullable(),
    /** The page shows the poster: a person said "not this face", or the check held the cut-out back and nobody took it. */
    poster: z.boolean(),
});

/**
 * The movie is not where it was. Nothing is made of the clip until it is back; its edit, its words and its plan are still
 * there.
 */
export const movieMissingSchema = z.object({
    state: z.literal("movie-gone"),
    /** Where it was last. */
    path: z.string(),
    /** "Load it again" (clip.movie.load) can help: as far as the app knows, the site still has it. */
    canLoad: z.boolean(),
    /** Why it cannot be loaded, as a sentence. */
    whyNot: z.string().nullable(),
});
export type MovieMissing = z.infer<typeof movieMissingSchema>;

/**
 * Parts of the movie were lost when it was loaded. The clip plays, with silence and a standing picture there, and the
 * same sentence stands first in `warnings`.
 */
export const movieLostSchema = z.object({
    /** "This file has 4 holes, 3.9 s are missing. Load it again." */
    say: z.string(),
    /** The same without what to do, for a place with a button. */
    what: z.string(),
    holes: z.number().int().positive(),
    missingSec: z.number(),
    /** Where the first one starts. */
    atSec: z.number(),
    /** "Load it again" (clip.movie.load) can help: as far as the app knows, the site still has it. */
    canLoad: z.boolean(),
    /** Why it cannot be loaded, as a sentence. */
    whyNot: z.string().nullable(),
});
export type MovieLost = z.infer<typeof movieLostSchema>;

export const clipCardSchema = z.object({
    /** A word that can get the channel punished (danger.ts); null when nothing was found. */
    danger: dangerSchema.nullable().default(null),
    clipId: z.string(),
    /** What the clip is called everywhere (clip-name.ts). */
    title: z.string(),
    streamer: z.string().nullable(),
    /** How much of its recording was loaded for it, from `atSec`. */
    durationSec: z.number(),
    /** How long `preview` is: what is left after the cuts. Null: there is none. */
    playsSec: z.number().nullable().default(null),
    stage: z.enum(CLIP_STAGES),
    /** Every step ran, so there is something to look at. */
    ready: z.boolean(),
    /** What is still missing, in words, while it is not ready. */
    step: z.string().nullable(),
    /** It is being made at this moment: "3 of 5: his face". Null while nothing works on it, also when it waits. */
    making: z.object({ at: z.number().int(), of: z.number().int(), what: z.string() }).nullable().default(null),
    /** The words of the program about a step that failed, for "Details". */
    details: z.string().nullable().default(null),
    /** Where the clip starts in its recording. */
    atSec: z.number().nullable(),
    recordingId: z.string().nullable(),
    /** Who found it. "viewers": they cut the moment out before the app did. "compilation": a full video of many clips. */
    origin: z.enum(["app", "person", "viewers", "studio", "compilation"]),
    /** The viewer who made the clip on the site. */
    clippedBy: z.string().nullable().default(null),
    /** Who kept or dropped it: "you", or the name of an agent. Null while nobody decided. */
    decidedBy: z.string().nullable(),
    /** Why it was chosen. Empty: somebody cut it by its seconds. */
    why: z.array(whySchema),
    /** Its colour: what it was chosen for, else what is heard in it most. */
    main: z.enum(REASONS).nullable(),
    /** The words that carry a moment which a reader found, and their second in `preview`. Null: no reader found it, or they were cut away. */
    quote: z.object({ words: z.string(), atSec: z.number() }).nullable().default(null),
    warnings: z.array(clipWarningSchema),
    /** A sentence when the clip cannot be played: its movie was moved or deleted. `missing` says what can be done. */
    gone: z.string().nullable(),
    missing: movieMissingSchema.nullable().default(null),
    lost: movieLostSchema.nullable().default(null),
    poster: z.string().nullable(),
    /** The clip as it would be posted: cut, upright, with its captions and its hook. */
    preview: z.string().nullable(),
    /** False: the clip was changed since `preview` was drawn, or nobody has drawn it. `clip.preview` draws it. */
    previewIsNow: z.boolean().default(false),
    /** How loud it is from its start to its end, 0..1; null while nobody measured it. */
    sound: z.array(z.number().min(0).max(1)).max(96).nullable(),
    cover: clipCoverSchema.nullable(),
    /** Where it is public. Absent: nowhere. */
    out: z
        .array(
            z.object({
                platform: z.enum(CLIP_PLATFORMS),
                views: z.number().int().nonnegative().nullable(),
                url: z.string().nullable(),
            })
        )
        .optional(),
    /** The laughs and the shouts, at the seconds of `preview`, for the hill of its sound. Absent: nobody listened to it yet. */
    marks: z
        .array(z.object({ reason: z.enum(REASONS), fromSec: z.number(), toSec: z.number(), say: z.string() }))
        .optional(),
    /** What the chat wrote most in this moment. */
    emote: z
        .object({ name: z.string(), picture: z.string().nullable(), count: z.number().int().positive() })
        .optional(),
    createdAt: z.string(),
});
export type ClipCard = z.infer<typeof clipCardSchema>;

/** A file of a list that this version cannot read. The list shows it as a row and goes on. */
export const unreadableSchema = z.object({ path: z.string(), why: z.string() });
