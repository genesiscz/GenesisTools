import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { candidateSchema } from "../../../candidates";
import { MOMENT_LEVELS } from "../../../moment-level";
import { REASONS, reasonChoiceSchema } from "../../../reasons";

/** Where a value comes from. The later one wins: the app's own, what he wants for all streamers, and for this one. */
export const MOMENT_LAYERS = ["app", "all", "streamer"] as const;

/** Who says the word: the chat writes it, or the streamer speaks it. */
export const WORD_SPEAKERS = ["chat", "he"] as const;

const curve = z.array(z.number().min(0).max(1)).max(240);
const word = z.string().trim().min(1).max(60);
/** Null: for all streamers. */
const streamer = z.string().min(1).nullable();

export const momentsSchema = z.object({
    /** The recording whose chat the numbers and the hill come from; null when none has a chat. */
    from: z.object({ recordingId: z.string(), title: z.string() }).nullable(),
    chat: curve.nullable(),
    /** What counts as a moment, one row for each reason. */
    reasons: z.array(
        reasonChoiceSchema.extend({ reason: z.enum(REASONS), title: z.string(), layer: z.enum(MOMENT_LAYERS) })
    ),
    words: z.array(
        z.object({
            word: z.string(),
            who: z.enum(WORD_SPEAKERS),
            /** The emote, when the word is one. */
            picture: z.string().nullable(),
            /** How many peaks of that chat it stands in. */
            peaks: z.number().int().nonnegative(),
            on: z.boolean(),
            /** A person added it, so he can take it away. */
            own: z.boolean(),
            curve: curve.nullable(),
        })
    ),
    /** How loud it was around the last peak, evenly from `fromSec` to `toSec`. Both count from the peak, which is at 0. */
    near: z.object({ sound: curve, fromSec: z.number().max(0), toSec: z.number().min(0) }).nullable(),
});
export type Moments = z.infer<typeof momentsSchema>;

export const momentsMethods = [
    defineMethod({
        name: "clips.momentLevel",
        params: z.object({ moment: z.string().min(1), level: z.enum(MOMENT_LEVELS).nullable() }).strict(),
        result: z.object({ candidate: candidateSchema }),
        doc: "How good a moment of a recording is, as a person says it. top, good and mid keep it, low drops it, null takes it back and the finder guesses again.",
        effect: "reversible",
    }),
    defineMethod({
        name: "moments.get",
        params: z.object({ streamer: z.string().min(1) }).strict(),
        result: momentsSchema,
        doc: "What counts as a moment for this streamer: how much each reason weighs, what stands around its peak, and the words of his chat and his own. Reads saved data only.",
        effect: "read",
    }),
    defineMethod({
        name: "moments.set",
        params: reasonChoiceSchema
            .partial()
            .extend({ streamer, reason: z.enum(REASONS) })
            .strict(),
        result: momentsSchema,
        doc: "Changes one reason for this streamer, or for all with streamer null. What is left out stays as it is.",
        effect: "reversible",
    }),
    defineMethod({
        name: "moments.word",
        params: z.object({ streamer, word, who: z.enum(WORD_SPEAKERS), on: z.boolean().nullable() }).strict(),
        result: momentsSchema,
        doc: "Switches a word on or off, or adds one. on null takes a word away that a person added.",
        effect: "reversible",
    }),
    defineMethod({
        name: "moments.try",
        params: z.object({ streamer: z.string().min(1), word, who: z.enum(WORD_SPEAKERS) }).strict(),
        result: z.object({ peaks: z.number().int().nonnegative(), curve: curve.nullable() }),
        doc: "Counts a word on the last chat, or on what he said, before a person trusts it. Saves nothing.",
        effect: "read",
    }),
] as const;
