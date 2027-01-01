import { z } from "zod";
import { readJsonFile, writeJsonFile } from "./json-file";
import { factsPathFor } from "./paths";
import { currentFacts } from "./said";

/** 0..1 of the source picture, from its top left corner. */
export const boxSchema = z.object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().min(0).max(1),
    height: z.number().min(0).max(1),
});
export type Box = z.infer<typeof boxSchema>;

export const SOUND_LABELS = ["laugh", "shout", "music", "applause", "silence"] as const;

const atSec = z.number().nonnegative();
const span = { fromSec: atSec, toSec: atSec };
const beforeAfter = z.object({ before: z.number(), after: z.number() });

/** What the sensors found in one cut moment. Every time counts from the start of the movie, in seconds. */
export const factSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("webcam-box"), ...span, box: boxSchema, score: z.number() }),
    z.object({
        kind: z.literal("head"),
        atSec,
        box: boxSchema,
        mouthOpen: z.number().nullable(),
        /** The point between the eyes and the nose, 0..1. Absent in a scan of an older app. */
        centre: z.object({ x: z.number(), y: z.number() }).optional(),
        /** Degrees that the face is turned: 0 into the camera, above 0 to the right side of the picture. */
        yaw: z.number().nullable().optional(),
        /** From where to where it reaches with cap, hair and headphones. Read from the cut-out of the person. */
        whole: z.object({ x: z.number(), width: z.number() }).optional(),
    }),
    /** A face outside the webcam window: somebody in a video call, or a face of the game. */
    z.object({ kind: z.literal("other-face"), atSec, box: boxSchema }),
    z.object({ kind: z.literal("sound"), ...span, label: z.enum(SOUND_LABELS), score: z.number() }),
    /**
     * A moment of one of the signals (signals/index.ts), by its id: how strong it is against his own usual, how sure it
     * is that it happened, and what a person reads.
     */
    z.object({
        kind: z.literal("signal"),
        id: z.string(),
        ...span,
        peakSec: atSec,
        score: z.number(),
        sure: z.number(),
        say: z.string(),
    }),
    /** Against the last minutes of the same stream; a clip with no recording around it is measured against itself. */
    z.object({ kind: z.literal("loudness"), atSec, z: z.number() }),
    z.object({
        kind: z.literal("chat-spike"),
        ...span,
        people: z.number().int(),
        z: z.number(),
        sample: z.array(z.string()),
        /** The same spike with each message at the time it was written, which is some seconds after the moment. */
        messages: z.array(z.object({ atSec, text: z.string() })).optional(),
    }),
    /** `estimated` marks a time that was spread over a sentence and not heard. */
    z.object({ kind: z.literal("word"), ...span, text: z.string(), estimated: z.boolean() }),
    /** `bar`: the first beat of a bar. */
    z.object({ kind: z.literal("beat"), atSec, bar: z.boolean().optional() }),
    /** A line once, from its first reading. `toSec` and `readings`: until when it stood there and how often it was read. */
    z.object({
        kind: z.literal("screen-text"),
        atSec,
        toSec: z.number().nonnegative().optional(),
        readings: z.number().int().positive().optional(),
        box: boxSchema,
        text: z.string(),
    }),
    /** How much each cell of a coarse grid changes in half a second (motion.ts reads it). */
    z.object({
        kind: z.literal("motion"),
        atSec,
        columns: z.number().int().positive(),
        cells: z.string().regex(/^(?:[0-9a-f]{2})+$/),
    }),
    /** How bright each cell of a coarse grid is (`mean`) and how much its points differ (`rough`), 0..255 (light.ts). */
    z.object({
        kind: z.literal("light"),
        atSec,
        columns: z.number().int().positive(),
        mean: z.string().regex(/^(?:[0-9a-f]{2})+$/),
        rough: z.string().regex(/^(?:[0-9a-f]{2})+$/),
    }),
    /**
     * A stretch in which the streamer's picture is arranged in one way (scenes/). `camera`: where the camera stands,
     * the whole picture when it fills it, null when it is not there. `second`: another person's camera at the same time.
     */
    z.object({
        kind: z.literal("scene"),
        ...span,
        camera: boxSchema.nullable(),
        second: boxSchema.nullable().optional(),
        overlays: z.array(boxSchema),
        /** He stands cut out in front of the game: `camera` is the place around him, and no window has edges there. */
        cutOut: z.boolean().optional(),
        /** Nothing is to be seen beside the camera: the game is on pause. */
        paused: z.boolean().optional(),
        sure: z.number(),
        /** Why it ended, seen from here. */
        ended: z.enum([
            "camera-moved",
            "camera-grew",
            "camera-shrank",
            "camera-gone",
            "camera-came",
            "scene-changed",
            "game-paused",
            "game-went-on",
            "clip-ended",
        ]),
    }),
    /** An overlay that stands still for most of the clip: a goal of the stream, a map or a menu of the game. */
    z.object({ kind: z.literal("still"), ...span, box: boxSchema }),
    /** A large picture that came over the moving game, stood still and went away again: mostly an advertisement. */
    z.object({ kind: z.literal("banner"), ...span, box: boxSchema }),
    /** The picture stands between two black or blurred bars; `box` is the part between them. */
    z.object({ kind: z.literal("bars"), ...span, box: boxSchema }),
    /** What stood under a click of a person, followed from there on (tracked.ts). `x` and `y` are the click. */
    z.object({
        kind: z.literal("tracked"),
        ...span,
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        score: z.number(),
        keys: z.array(z.object({ atSec, box: boxSchema })).min(2),
    }),
    /**
     * The cut-out of the person holds still from here to there; `box` is the part of the picture it was made in. `tops`
     * is where the person ends above, with hair and cap, 0..1 of the picture.
     */
    z.object({
        kind: z.literal("matte"),
        ...span,
        box: boxSchema,
        score: z.number(),
        tops: z.array(z.object({ atSec, y: z.number() })),
    }),
    /** A word that YouTube took out of its captions (`[ __ ]`): the place of a swear word. */
    z.object({ kind: z.literal("censored"), ...span, estimated: z.boolean() }),
    /**
     * The voice alone, as a file beside the movie. `music` and `speech` are what the sound classifier hears before and
     * after, 0..1; `restDb` is the level where nobody speaks and `voiceDb` where somebody does.
     */
    z.object({
        kind: z.literal("voice"),
        ...span,
        file: z.string(),
        music: beforeAfter,
        speech: beforeAfter,
        voiceDb: beforeAfter.nullable(),
        restDb: beforeAfter.nullable(),
    }),
    /** Two moments whose pictures are close: 95 of 100 points differ by at most `difference` of 255. The clip can end at `toSec` and begin at `fromSec` (loop-frames.ts). */
    z.object({ kind: z.literal("loop"), ...span, difference: z.number(), usual: z.number(), step: z.number() }),
    /** One viewer message at the time it was written. `by` numbers the people; `earlierSec`: written before the clip. */
    z.object({
        kind: z.literal("chat-line"),
        atSec,
        earlierSec: z.number().positive().optional(),
        text: z.string(),
        by: z.number().int().nonnegative(),
        emotes: z.array(z.object({ id: z.string(), name: z.string() })),
    }),
    /** The picture of the emote that most people wrote at once, loaded from the site. */
    z.object({
        kind: z.literal("emote-art"),
        atSec,
        name: z.string(),
        file: z.string(),
        people: z.number().int(),
        uses: z.number().int(),
    }),
]);
export type Fact = z.infer<typeof factSchema>;
export type FactKind = Fact["kind"];
export type FactOf<K extends FactKind> = Extract<Fact, { kind: K }>;

export const factsFileSchema = z.object({
    version: z.literal(1),
    movie: z.string(),
    durationSec: z.number().positive(),
    /**
     * The sensors that ran, so a new version of one runs again and an absent fact is not read as "nothing there".
     * `input` marks which version of its file (a transcript, a chat) a sensor read, so a new one is read again.
     */
    sensors: z.array(z.object({ id: z.string(), version: z.number().int(), input: z.string().optional() })),
    facts: z.array(factSchema),
});
export type FactsFile = z.infer<typeof factsFileSchema>;

export const startOf = (fact: Fact) => ("atSec" in fact ? fact.atSec : fact.fromSec);
export function factsOf<K extends FactKind>(file: FactsFile, kind: K): FactOf<K>[] {
    return file.facts.filter((fact): fact is FactOf<K> => fact.kind === kind);
}

export function readSavedFacts(movie: string): FactsFile | undefined {
    return readJsonFile(factsPathFor(movie), factsFileSchema);
}

/**
 * The facts with the words as they are now (said.ts). Who changes the facts and saves them again reads the saved ones,
 * or a correction would be written over what was heard.
 */
export function readFacts(movie: string): FactsFile | undefined {
    const saved = readSavedFacts(movie);
    return saved && currentFacts(saved, movie);
}

export function saveFacts(facts: FactsFile): FactsFile {
    return writeJsonFile(factsPathFor(facts.movie), factsFileSchema, facts);
}
