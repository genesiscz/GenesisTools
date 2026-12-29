import { z } from "zod";
import { AUDIENCES } from "../../../audience/levels";
import { effectParamSchema, paramValueSchema, paramValuesSchema } from "../../../params";

/** Who may watch a clip: the dial, and every rude word by itself. */

/** How a word is hidden: the ways by their ids (audience.sets names them), and every other value that somebody chose. */
const mixSchema = z
    .object({ sound: z.string(), letters: z.string(), picture: z.string() })
    .catchall(paramValueSchema.nullable());

export const rudeWordSchema = z.object({
    id: z.string(),
    /** A scream is no word: "hidden" means that it is softer. */
    kind: z.enum(["word", "scream"]),
    /** When the word itself is said, in seconds of the clip's movie. */
    fromSec: z.number(),
    toSec: z.number(),
    /** Empty: YouTube left it out, nobody speaks there, or it is a scream. */
    text: z.string(),
    /** What is read there now: the word, or what stands instead of it. */
    reads: z.string(),
    /** Null: no rude word; a person chose it. */
    level: z.enum(["strong", "mild"]).nullable(),
    estimated: z.boolean(),
    censored: z.boolean(),
    hidden: z.boolean(),
    /** When it is hidden, with the room around it. Null: it is heard. */
    cover: z.object({ fromSec: z.number(), toSec: z.number() }).nullable(),
    /** What the level says about it. */
    wanted: z.boolean(),
    /** "hand": he turned it over, and the level does not turn it back. */
    by: z.enum(["level", "hand"]),
    /** The proposal that hides it. */
    proposal: z.string().nullable(),
    /** How it is hidden. Null: it is heard. */
    mix: mixSchema.nullable(),
    /** Somebody chose this mix for this one word. */
    ownMix: z.boolean(),
});

export const shownAudienceSchema = z.object({
    level: z.enum(AUDIENCES),
    /** Every step of the dial with what it would do, so that a hand sees it before it lets go. */
    levels: z.array(
        z.object({
            id: z.enum(AUDIENCES),
            title: z.string(),
            about: z.string(),
            hides: z.array(z.string()),
            shows: z.array(z.string()),
            say: z.string(),
        })
    ),
    words: z.array(rudeWordSchema),
    say: z.string(),
    /** So many words are as he said, and not as the level wants them. */
    byHand: z.number().int(),
    /** The words that are not as the level wants them, and nobody said so. clip.look with the same level turns them over. */
    open: z.array(z.string()),
    openSay: z.string().nullable(),
    /** How a word is hidden when nobody chose something for it, and the ready mix that this is. */
    mix: mixSchema,
    set: z.string().nullable(),
    /** A word that he turned over in three clips. audience.learn answers it, also with "no". */
    offer: z.object({ text: z.string(), rude: z.boolean(), say: z.string() }).nullable(),
});

/** The dial of a full video. */
export const videoAudienceSchema = z.object({
    /** Null: each clip keeps its own level. */
    level: z.enum(AUDIENCES).nullable(),
    levels: z.array(z.object({ id: z.enum(AUDIENCES), title: z.string(), about: z.string(), say: z.string() })),
    say: z.string(),
    /** One row for each entry of the plan whose clip was scanned. */
    clips: z.array(
        z.object({
            ...{ entry: z.string(), clipId: z.string(), title: z.string(), level: z.enum(AUDIENCES) },
            ...{ hidden: z.number().int(), heard: z.number().int() },
            /** As somebody said in the clip itself: no level of the video changes them. */
            byHand: z.number().int(),
            /** Screams that are softer. */
            softer: z.number().int(),
        })
    ),
});

export const mixSetSchema = z.object({
    id: z.string(),
    title: z.string(),
    about: z.string(),
    /** One that he saved. */
    own: z.boolean(),
    values: paramValuesSchema,
});

/** `uses`: the controls that say something only with it. */
const waySchema = z.object({ id: z.string(), title: z.string(), uses: z.array(z.string()) });
export const waysSchema = z.object({
    /** Every control of a mix: the three parts, and what belongs to one way of them. */
    params: z.array(effectParamSchema),
    sounds: z.array(waySchema),
    /** `example`: how a word looks with it. */
    letters: z.array(waySchema.extend({ example: z.string() })),
    /** `blocked`: why this clip cannot have it. */
    pictures: z.array(waySchema.extend({ blocked: z.string().nullable() })),
});
