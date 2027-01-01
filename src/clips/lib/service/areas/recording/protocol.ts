import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { WORDS_FROM } from "../../../reader/words-from";
import { WORD_SPEAKERS } from "../moments/protocol";

const id = z.string().min(1);
export const MOST_WORDS = 6;
/** One look at a part of a recording: no longer than this, and no finer. */
export const NEAR_MOST_SEC = 600;
export const NEAR_POINTS = 240;
const curve = z.array(z.number().min(0).max(1)).max(NEAR_POINTS).nullable();

export const recordingWordsSchema = z.object({
    /** One count for each quarter of an hour. */
    stepSec: z.number().positive(),
    /** How many messages the saved chat has; null without one. */
    messages: z.number().int().nonnegative().nullable(),
    words: z
        .array(
            z.object({
                word: z.string(),
                who: z.enum(WORD_SPEAKERS),
                /** The emote, when the word is one and its picture is saved. */
                picture: z.string().nullable(),
                /**
                 * The peaks of the word in each step from the start of the recording: the places where many write it
                 * together. moments.get counts the same ones.
                 */
                counts: z.array(z.number().int().nonnegative()),
            })
        )
        .max(MOST_WORDS),
});
export type RecordingWords = z.infer<typeof recordingWordsSchema>;

export const recordingNearSchema = z.object({
    /** Evenly from fromSec to toSec. Null: nobody measured it yet, or it cannot be loaded. */
    sound: curve,
    chat: curve,
    /** The sound of this part is being loaded. The event "changed" names the recording when it is there: ask again. */
    loading: z.boolean(),
});
export type RecordingNear = z.infer<typeof recordingNearSchema>;

export const recordingReadSchema = z.object({
    /**
     * Where the words come from. `from` null: it has none, and `workSec` is what a transcription would take. `share` is
     * how much of the recording they cover.
     */
    words: z.object({
        from: z.enum(WORDS_FROM).nullable(),
        say: z.string(),
        workSec: z.number().nullable(),
        share: z.number().min(0).max(1).nullable(),
    }),
    /** Null without words. `say` is the sentence for the question to a person. */
    plan: z
        .object({
            calls: z.number().int(),
            inputTokens: z.number().int(),
            outputTokens: z.number().int(),
            /** It was read before; a new job only rates the moments again. */
            isDone: z.boolean(),
            say: z.string(),
            /** Whose Claude plan it uses. Null: nobody may read yet, and `needs` says why. who.get has the choices. */
            account: z.string().nullable(),
            needs: z.string().nullable(),
        })
        .nullable(),
});

export const recordingMethods = <J extends z.ZodType>(job: J) =>
    [
        defineMethod({
            name: "recording.read",
            params: z.object({ vodId: id, confirmed: z.literal(true).optional() }).strict(),
            // The job that reads it now, also when another window started it. Null while nothing does.
            result: recordingReadSchema.extend({ job: job.nullable() }),
            doc: "Claude Sonnet reads the words of the recording and chooses the moments that a stranger understands, each with a sentence why. It uses the person's Claude plan, so it answers the plan and no job until the call says confirmed. When the person did not let GenesisTools use the account, the job says so, and the same call asks him again. Stop it with job.cancel; the same call goes on where it was. recording.candidates has the moments afterwards.",
            effect: "reversible",
        }),
        defineMethod({
            name: "recording.transcribe",
            params: z.object({ vodId: id, confirmed: z.literal(true).optional() }).strict(),
            result: z.discriminatedUnion("status", [
                z.object({ status: z.literal("present") }),
                z.object({
                    status: z.literal("confirm"),
                    soundSec: z.number(),
                    workSec: z.number(),
                    say: z.string(),
                }),
                z.object({ status: z.literal("started"), job }),
            ]),
            doc: "This Mac writes down what is said in the whole recording, for free and in parts of half an hour, only with confirmed: true, which a person gives. Without it the call says how long that takes. A stop loses at most one part, and the same call goes on. Twitch and Kick only.",
            effect: "reversible",
            reaches: ["user"],
        }),
        defineMethod({
            name: "recording.words",
            params: z.object({ vodId: id }).strict(),
            result: recordingWordsSchema,
            doc: "The words that the chat reacts with, the strongest first, with the peaks of each in every quarter of an hour. Reads saved data only.",
            effect: "read",
        }),
        defineMethod({
            name: "recording.near",
            params: z
                .object({ vodId: id, fromSec: z.number().nonnegative(), toSec: z.number().positive() })
                .strict()
                .refine(({ fromSec, toSec }) => toSec > fromSec && toSec - fromSec <= NEAR_MOST_SEC, {
                    message: `The part ends after its start and is at most ${NEAR_MOST_SEC / 60} minutes long`,
                }),
            result: recordingNearSchema,
            doc: "The sound and the chat of one part, close enough to find the start of a sentence. It answers at once; a sound that nobody measured is loaded behind it, and loading says so.",
            effect: "read",
        }),
    ] as const;
