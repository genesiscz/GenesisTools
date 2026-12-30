import { CONSENT_KINDS } from "@genesiscz/utils/ai/voices/types";
import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { UNTIL } from "../studio/needs";
import { needRowSchema, studioDetailSchema } from "../studio/overview";
import { OWN_VOICE_WAYS, ownVoiceStateSchema } from "../studio/own-voice";
import { scriptChangeSchema } from "../studio/script";
import { foundSchema, LICENCES, seriesSchema } from "../studio/types";
import { studioVoiceSchema } from "../studio/voices";

/** Videos that are made from a script. Every change of one answers it as `studio.get` does. */

const id = z.string().min(1);
const until = z.enum(UNTIL);
const job = z.object({ jobId: z.string() });

export const learnVoiceParams = z
    .object({
        /** The path of the recording. It stands in no log and in no saved job. */
        recording: z.string().min(1),
        name: z.string().trim().min(1, "Give the voice a name.").max(60, "Give the voice a shorter name."),
        /** The language of the video. One that no way speaks is refused in words, not by this shape. */
        language: z.string().min(2),
        way: z.enum(OWN_VOICE_WAYS),
        consent: z.enum(CONSENT_KINDS),
        /** The site that the window named beside the consent. A way that sends the recording anywhere else is refused. */
        sendsTo: z.string().min(1).optional(),
        /** The bytes to load that the person saw. More than that is refused. */
        loadsBytes: z.number().int().nonnegative(),
        /** Comes only from a click of a person in the window. */
        confirmed: z.literal(true),
    })
    .strict();

export const studioMethods = [
    defineMethod({
        name: "studio.list",
        params: z.object({}).strict(),
        result: z.object({
            videos: z.array(
                z.object({
                    id,
                    question: z.string(),
                    revision: z.number().int(),
                    series: z.string(),
                    language: z.string(),
                    sentences: z.number().int(),
                    /** The clip of its last build, or null. */
                    clipId: z.string().nullable(),
                })
            ),
            series: z.array(seriesSchema),
            /** What a shot can draw, and the JSON schema of its values. */
            drawings: z.array(z.object({ id, title: z.string(), values: z.record(z.string(), z.unknown()) })),
        }),
        doc: "Every video of the Studio, the kinds of videos (series), and the drawings that a shot can name with their values.",
        effect: "read",
    }),
    defineMethod({
        name: "studio.new",
        params: z
            .object({
                question: z.string().min(1),
                series: id.optional(),
                id: id.optional(),
                language: id.optional(),
                voice: id.optional(),
            })
            .strict(),
        result: studioDetailSchema,
        doc: "Starts a video that answers a question. It takes a copy of the series, so a later change of the series changes no video. Another language takes a voice of this Mac that speaks it.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.get",
        params: z.object({ videoId: id, until: until.optional() }).strict(),
        result: studioDetailSchema,
        doc: "The whole video: script, sources, facts, what is wrong with each sentence and who said yes to it, what is still needed and what it would cost, what stops a post, and the lines that a post has to carry.",
        effect: "read",
    }),
    defineMethod({
        name: "studio.set",
        params: z
            .object({
                videoId: id,
                /** The one that you read. */ revision: z.number().int(),
                change: scriptChangeSchema,
            })
            .strict(),
        result: studioDetailSchema,
        doc: "Changes the question, the sentences, the facts, the music, the look or the voice. What is left out stays. A revision that is not the newest is refused. The yes of a person cannot be given here, and one that was given ends by itself when the words changed.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.source",
        params: z.object({ videoId: id, url: z.string().url() }).strict(),
        result: studioDetailSchema,
        doc: "Loads a page and keeps its words, so that every quote is looked up in what the page says.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.fact",
        params: z
            .object({ videoId: id, source: id, says: z.string().min(1), quote: z.string().min(1), id: id.optional() })
            .strict(),
        result: studioDetailSchema,
        doc: "A row of the fact sheet: what is true, and the passage that says it, word for word. A quote that the source does not hold is refused with the nearest passage.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.find",
        params: z
            .object({
                videoId: id,
                id,
                kind: foundSchema.shape.kind.default("picture"),
                /** A file on this Mac or the address of the file itself. */
                from: z.string().min(1),
                title: z.string().min(1),
                author: z.string().nullable().default(null),
                archive: z.string().min(1),
                page: z.string().min(1),
                licence: z.enum(LICENCES),
                licenceText: z.string().optional(),
            })
            .strict(),
        result: studioDetailSchema,
        doc: "Takes a found picture, a sound or music into the video, with the page and the licence as they are now. A licence that the series does not allow is refused.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.verdict",
        params: z
            .object({
                videoId: id,
                scene: id,
                /** The `key` of the check that he had before his eyes. When anything of it changed since, the yes is refused. */
                key: id,
                holds: z.boolean(),
                /** Comes only from a click of a person beside the quote. */ confirmed: z.literal(true),
            })
            .strict(),
        result: studioDetailSchema,
        doc: "The yes or no of a person to one sentence as he read it, beside its quotes and the words of the voice. An agent must never send it. A post needs it for every sentence.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.accept",
        params: z
            .object({
                videoId: id,
                /** The `key` of `extras` that he watched. */
                key: id,
                /** Comes only from a click of a person who watched the movie. */ confirmed: z.literal(true),
            })
            .strict(),
        result: studioDetailSchema,
        doc: "The yes of a person to what is in the movie beside its sentences: the music, made pictures, and what somebody changed in the edit. An agent must never send it. Another file or another change needs a new yes.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.still",
        params: z
            .object({
                videoId: id,
                scene: id,
                shot: id.optional(),
                atSec: z.number().nonnegative().optional(),
                width: z.number().int().min(90).max(1080).optional(),
            })
            .strict(),
        result: z.object({ path: z.string(), atSec: z.number(), seconds: z.number() }),
        doc: "A small picture of one shot, also before there is a voice. Without a second it shows the shot when everything stands in its place. The same question again costs nothing.",
        effect: "read",
    }),
    defineMethod({
        name: "studio.make",
        params: z.object({ videoId: id, until: until.optional(), only: z.array(id).optional() }).strict(),
        result: z.object({
            jobs: z.array(z.string()),
            /** What costs something and waits for a person. Nothing of it was sent. */
            bill: z
                .object({
                    parts: z.array(needRowSchema),
                    maxUsd: z.number(),
                    quotaAccounts: z.array(z.string()),
                    fingerprint: z.string(),
                })
                .nullable(),
        }),
        doc: "Makes the parts that cost nothing, one job for each. What costs something is answered as a bill and not sent; show it to the person and send its fingerprint to studio.yes.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.yes",
        params: z
            .object({ videoId: id, until: until.optional(), fingerprint: z.string(), confirmed: z.literal(true) })
            .strict(),
        result: z.object({ jobs: z.array(z.string()) }),
        doc: "The yes of a person to exactly the bill that he saw, and then its parts are made. It never raises the spending limit. An agent must never send it.",
        effect: "destructive",
    }),
    defineMethod({
        name: "studio.voices",
        params: z.object({ language: id }).strict(),
        result: z.object({ voices: z.array(studioVoiceSchema) }),
        doc: "The free voices of this Mac that speak this language, with what a post says about each and the model that is still missing. The voices of the system are not in the list.",
        effect: "read",
    }),
    defineMethod({
        name: "studio.loadVoice",
        params: z.object({ provider: id, model: id, confirmed: z.literal(true) }).strict(),
        result: job,
        doc: "Loads the model of a voice to this Mac, after a person saw how large it is and said yes. An agent must never send it.",
        effect: "destructive",
    }),
    defineMethod({
        name: "studio.ownVoice",
        params: z.object({}).strict(),
        result: ownVoiceStateSchema,
        doc: "The ways to learn a voice from a recording: what each one has to load first, where it sends the recording, and why it cannot learn here when that is so. A service is among them only after a person turned it on.",
        effect: "read",
    }),
    defineMethod({
        name: "studio.learnVoice",
        params: learnVoiceParams,
        result: job,
        doc: "Learns a voice from a recording, after a person said whose voice it is and saw what has to be loaded. The recording is not kept. An agent must never send it.",
        effect: "destructive",
    }),
    defineMethod({
        name: "studio.forgetVoice",
        params: z.object({ id, confirmed: z.literal(true) }).strict(),
        result: z.object({}),
        doc: "Ends a learned voice (`learned.id` of studio.voices). Its folder goes to the trash of tools rm, so it can be undone for a while; a voice that a service holds is deleted there for good. An agent must never send it.",
        effect: "destructive",
    }),
    defineMethod({
        name: "studio.removeLearningFiles",
        params: z.object({ confirmed: z.literal(true) }).strict(),
        result: z.object({}),
        doc: "Takes away the files that only learning a voice needs (`learningFiles` of studio.ownVoice), to the trash of tools rm. The learned voices stay and speak, and the next voice loads the files again. It is refused while a voice is made. An agent must never send it.",
        effect: "destructive",
    }),
    defineMethod({
        name: "studio.again",
        params: z.object({ videoId: id, scene: id, part: id }).strict(),
        result: job,
        doc: "Makes one part that costs nothing once more, as its next take. The newest take shows until another one is picked.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.pick",
        params: z.object({ videoId: id, scene: id, part: id, orderId: id }).strict(),
        result: studioDetailSchema,
        doc: "Chooses which take of a part shows.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.build",
        params: z
            .object({
                videoId: id,
                /** The person read what moves and what is lost. */ confirmed: z.literal(true).optional(),
            })
            .strict(),
        result: z.discriminatedUnion("status", [
            z.object({ status: z.literal("started"), jobId: z.string(), clipId: z.string() }),
            z.object({
                status: z.literal("confirm"),
                clipId: z.string(),
                movedSec: z.number(),
                lost: z.array(z.string()),
                touched: z.array(z.string()),
                question: z.string(),
            }),
        ]),
        doc: "Joins the voices and the pictures to the movie of the clip studio-<video>, with captions, music and sounds. Only what changed is made again. When somebody changed the edit by hand and something of it would move or be lost, it asks first.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.write",
        params: z
            .object({
                videoId: id,
                language: id.optional(),
                notes: z.string().optional(),
                /** Writes the script anew; the pages and the facts stay. */
                again: z.boolean().optional(),
                /** Searches with Brave too, whose key may charge for each search. */
                brave: z.boolean().optional(),
            })
            .strict(),
        result: job,
        doc: "From the question to a script: finds pages, keeps their words, writes facts with their quotes, then 8 to 11 sentences with their drawings. It uses the Claude subscription and nothing else. The job's result path holds the answer: what it could not prove and what the calls took. Each step is saved, so a stop loses nothing.",
        effect: "reversible",
    }),
    defineMethod({
        name: "studio.judge",
        params: z.object({ videoId: id, again: z.boolean().optional() }).strict(),
        result: job,
        doc: "A second look at every sentence, with a fresh context: does the page say this? says-it, says-less, says-other or cannot-tell, with the words of the page. It only makes a sign stricter and never stands for the yes of a person. It uses the Claude subscription.",
        effect: "reversible",
    }),
] as const;
