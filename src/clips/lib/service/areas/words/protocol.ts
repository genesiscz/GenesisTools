import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { WHOLE_STREAM } from "../../../settings";
import { shape } from "../../shape";

/**
 * The words of a clip, for the lane of the words in the window. A correction builds the captions and every accepted
 * effect that shows words again, as one step that `clip.undo` takes back.
 */

const clipId = z.string().min(1);

const lineSchema = z.object({
    n: z.number().int(),
    fromSec: z.number(),
    toSec: z.number(),
    text: z.string(),
    /** True: corrected. "from his list": a word that was corrected for this streamer before. */
    fixed: z.union([z.boolean(), z.literal("from his list")]),
    words: z.array(z.object({ fromSec: z.number(), toSec: z.number(), text: z.string() })),
});

const written = z.object({
    lines: z.array(lineSchema),
    /** The effects that were built again. */
    renewed: z.array(z.string()),
    warnings: z.array(z.string()),
});

const spans = z.array(z.object({ fromSec: z.number(), toSec: z.number(), text: z.string() }));

const wordsSettings = z.object({ wholeStream: z.enum(WHOLE_STREAM) });

export const wordsMethods = [
    defineMethod({
        name: "words.settings.get",
        params: z.object({}).strict(),
        result: wordsSettings,
        doc: 'Who writes down a whole recording without words: "button", the person with a press, or "by-itself", the app when a recording is opened or prepared.',
        effect: "read",
    }),
    defineMethod({
        name: "words.settings.set",
        params: wordsSettings.strict(),
        result: wordsSettings,
        doc: "Changes that setting. Only a person does.",
        effect: "reversible",
    }),
    defineMethod({
        name: "clip.words.loose",
        params: z.object({ clipId, pauseSec: z.number().min(0.2).max(10).optional() }).strict(),
        result: z.object({ pauses: spans, sounds: spans, fillers: spans, swears: spans }),
        doc: "What can go out without losing a word that says something: pauses longer than pauseSec (0.6), sounds such as ehm, filler words such as jako, and the strong swear words. Nothing changes; piece.cut takes them out, and the effect bleep covers one.",
        effect: "read",
    }),
    defineMethod({
        name: "clip.words",
        params: z.object({ clipId }).strict(),
        result: z.object({ lines: z.array(lineSchema) }),
        doc: "What is said in the clip, line by line with each word and its seconds. Empty when nobody wrote it down.",
        effect: "read",
    }),
    defineMethod({
        name: "clip.words.set",
        params: z
            .object({
                clipId,
                format: shape,
                n: z.number().int().positive(),
                text: z.string().max(300),
                /** More lines of the same correction: a block of the window can go over the end of a line. */
                also: z.array(z.object({ n: z.number().int().positive(), text: z.string().max(300) })).optional(),
                always: z.boolean().optional(),
            })
            .strict(),
        result: written,
        doc: "Rewrites line n, in every shape of the clip; an empty text hides it. `always` remembers the corrected words for this streamer at once.",
        effect: "reversible",
    }),
    defineMethod({
        name: "clip.words.replace",
        params: z
            .object({
                clipId,
                format: shape,
                find: z.string().min(1).max(100),
                replace: z.string().max(100),
                always: z.boolean().optional(),
            })
            .strict(),
        result: written.extend({ replaced: z.number().int() }),
        doc: "Corrects a word or a phrase everywhere in the clip, whole words only.",
        effect: "reversible",
    }),
] as const;
