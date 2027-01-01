import { fileRefSchema, jsonSchema } from "@genesiscz/utils/ai/catalog/media/types";
import { z } from "zod";

export const makerSchema = z.object({
    accountId: z.string(),
    provider: z.string(),
    model: z.string(),
    size: z.string().optional(),
});
/** Who makes a kind of part: one account and one model, named by a person. */
export type Maker = z.infer<typeof makerSchema>;

/** A kind of video that comes again: the science series. File: clips/series/<id>/series.json, its pictures beside it. */
export const seriesSchema = z.looseObject({
    version: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    title: z.string(),
    language: z.string(),
    /** For the writer: what the series is, how it speaks, what it never does. */
    about: z.string(),
    seconds: z.object({ min: z.number(), max: z.number() }),
    look: z.object({
        words: z.string(),
        pictures: z.array(fileRefSchema),
        colors: z.array(z.string()).min(2).max(5),
        captions: z.string().nullable(),
    }),
    /** Figures that come again. The sheet goes into every made picture that names them. */
    cast: z.array(z.object({ id: z.string(), title: z.string(), words: z.string(), sheet: z.array(fileRefSchema) })),
    /** A new series speaks with the voice of this Mac: accountId "this-mac", provider "macos". */
    voice: makerSchema.extend({ name: z.string() }),
    /** Null at first. A person puts an account and a model there; there is no second choice. */
    makers: z.object({
        picture: makerSchema.nullable(),
        motionDraft: makerSchema.nullable(),
        motion: makerSchema.nullable(),
        writer: makerSchema.nullable(),
        judge: makerSchema.nullable(),
    }),
    rules: z.object({
        claims: z.enum(["proved", "free"]),
        sourcesForHook: z.number().int(),
        licences: z.array(z.string()),
        /** Whether a service may make pictures and movements for it. */
        madePictures: z.enum(["allowed", "never"]).default("allowed"),
    }),
});
export type Series = z.infer<typeof seriesSchema>;

/** A voice that is heard in a movie, as the row of the catalog names it. */
export const usedVoiceSchema = z.object({
    provider: z.string(),
    model: z.string(),
    name: z.string().default(""),
    /** Learned from a recording of a person. It stays here when the voice is forgotten, so a post still says it. */
    learned: z.literal(true).optional(),
});
export type UsedVoice = z.infer<typeof usedVoiceSchema>;
/** Nobody noted the voice. No row of the catalog has this name, so nothing with it is posted. */
const UNKNOWN_VOICE: UsedVoice = { provider: "", model: "", name: "" };

export const LICENCES = ["public-domain", "cc0", "cc-by", "own"] as const;
/** A picture or a sound from an archive: the page, the licence as the archive wrote it and the file are kept together. */
export const foundSchema = z.object({
    id: z.string(),
    kind: z.enum(["picture", "music", "sound"]),
    file: fileRefSchema,
    title: z.string(),
    author: z.string().nullable(),
    archive: z.string(),
    page: z.string(),
    licence: z.enum(LICENCES),
    licenceText: z.string(),
    readAt: z.string(),
    /** The voices that a program made and that are heard in it. Whatever its page says, their terms count. */
    voices: z.array(usedVoiceSchema).default([]),
});

/** A row of the fact sheet. The script is written from it. Code finds the quote in the saved text of the source. */
export const factSchema = z.object({ id: z.string(), says: z.string(), source: z.string(), quote: z.string() });
export type Fact = z.infer<typeof factSchema>;
/** What a sentence claims: its own words, the facts that carry them, and a sum that the program works out: "500000 / 1000 = 500". */
export const claimSchema = z.object({
    part: z.string(),
    kind: z.enum(["fact", "cause"]),
    facts: z.array(z.string()),
    sum: z.string().nullable(),
});

export const MOVES = ["in", "out", "left", "right", "still"] as const;
export const seeSchema = z.discriminatedUnion("from", [
    z.object({ from: z.literal("found"), picture: z.string(), move: z.enum(MOVES) }),
    /** Drawn by code, frame by frame: exact, moving and free. */
    z.object({ from: z.literal("drawing"), drawing: z.string(), values: z.record(z.string(), jsonSchema) }),
    /** Made by the picture maker of the series, with a slow move. */
    z.object({ from: z.literal("made"), words: z.string(), cast: z.array(z.string()), move: z.enum(MOVES) }),
    /** The same made picture, moved by the video maker. */
    z.object({ from: z.literal("motion"), words: z.string(), cast: z.array(z.string()), action: z.string() }),
    z.object({
        from: z.literal("movie"),
        path: z.string(),
        fromSec: z.number(),
        /** The content of the film when it was put in. Only code writes it. Null: an older version put it in. */
        sha: z.string().nullable().default(null),
    }),
]);
export type See = z.infer<typeof seeSchema>;
/** What is seen from one word of the sentence on. One to three in a sentence. */
export const shotSchema = z.object({ id: z.string(), fromWord: z.number().int().nonnegative(), see: seeSchema });

export const studioSceneSchema = z.object({
    id: z.string(),
    /** As it is read in the captions: "500 t". */
    say: z.string(),
    /** As it is spoken, in words: "pět set tun". Null: the same. */
    sayAs: z.string().nullable(),
    /** His own voice for this sentence, with the name of the words that it speaks: see wordsKey. Null: the voice of the series. */
    spoken: fileRefSchema
        .extend({
            of: z.string(),
            /** A person said that it is his own voice. Nobody else may, and without it no post goes out with it. */
            by: z.literal("person").nullable().default(null),
        })
        .nullable(),
    shots: z.array(shotSchema).min(1).max(3),
    claims: z.array(claimSchema),
    /** The last answer for exactly these words and quotes: see proof.ts. The quote is the passage that a judge read. */
    verdict: z
        .object({ key: z.string(), by: z.enum(["judge", "person"]), holds: z.boolean(), quote: z.string().nullable() })
        .nullable(),
    /** The order that a person chose for a part ("voice", "<shot>/picture", "<shot>/motion"); absent: the newest. */
    picked: z.record(z.string(), z.string()),
});
export type StudioScene = z.infer<typeof studioSceneSchema>;

/** File: clips/studio/<id>/video.json; the text of each source in sources/<sha>.txt. The orders are in the AI layer. */
export const studioVideoSchema = z.looseObject({
    version: z.literal(1),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    /** Rises with each save; a save with an older one is refused, so a window and an agent never overwrite each other. */
    revision: z.number().int(),
    question: z.string(),
    /** A copy: a later change of the series changes no finished video. */
    series: seriesSchema,
    sources: z.array(
        z.object({
            id: z.string(),
            url: z.string(),
            title: z.string(),
            site: z.string(),
            sha: z.string(),
            readAt: z.string(),
        })
    ),
    facts: z.array(factSchema),
    found: z.array(foundSchema),
    scenes: z.array(studioSceneSchema),
    music: z.object({ found: z.string(), volume: z.number() }).nullable(),
    /** What the movie of the clip was built from; null before the first build. */
    built: z
        .object({
            clipId: z.string(),
            /** Of everything that is seen and heard in the movie, so that nothing is built twice. */
            key: z.string(),
            /** What the script said then: see scriptKey. Null: an older version built it, so nobody knows. */
            script: z.string().nullable().default(null),
            /** The mark of the edit as the Studio left it. Another one means that a hand changed the edit. */
            edit: z.string(),
            /** The same with the content of every file that the edit plays: see editStateOf. Null: nobody noted it. */
            editState: z.string().nullable().default(null),
            /** The voices that are heard in the movie. A later choice of another voice does not change what was built. */
            voices: z.array(usedVoiceSchema).default([UNKNOWN_VOICE]),
            scenes: z.array(z.object({ id: z.string(), fromUs: z.number(), toUs: z.number(), say: z.string() })),
        })
        .nullable(),
    /** What a person said yes to beside the sentences: a music, a made picture, a changed edit. By content: see extras.ts. */
    accepted: z.array(z.object({ key: z.string(), what: z.string(), at: z.string() })).default([]),
    /**
     * A build that runs now, or one that was cut off. It is written before the movie is replaced and goes with the end of
     * the build. Until then the movie is none: nobody exports or posts it, and the next build makes it anew.
     */
    building: z
        .object({
            key: z.string(),
            at: z.string(),
            /** The edit before it was the one of the Studio, so nothing of a person is in it. */
            ownEdit: z.boolean(),
        })
        .nullable()
        .default(null),
});
export type StudioVideo = z.infer<typeof studioVideoSchema>;
