import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { clipCoverSchema } from "../../../clip-card";
import { AFTER_STREAM } from "../../../watch";

/** One row of the side list. */
export const streamerRowSchema = z.object({
    slug: z.string(),
    name: z.string(),
    /** His picture from the site, or null. */
    picture: z.string().nullable(),
    /** Which of the marks for streamers is his. The skin knows what colour that is. */
    mark: z.number().int().min(0).max(5),
    live: z.boolean(),
    watched: z.boolean(),
    after: z.enum(AFTER_STREAM),
    /** So many clips when "after" is "prepare". */
    count: z.number().int().min(1).max(20),
    /** His clips that nobody decided yet. */
    waiting: z.number().int().nonnegative(),
    /** All of his clips, and the posts of them that are still to go out or wait for the person. */
    counts: z.object({ clips: z.number().int().nonnegative(), posts: z.number().int().nonnegative() }),
    /** Whether he allows clips, as his profile says it; null without a profile. */
    verdict: z.string().nullable(),
    program: z.string().nullable(),
    /** Where the programme wants the link of each post. */
    submit: z
        .object({ how: z.enum(["form", "email"]), to: z.string() })
        .nullable()
        .optional(),
});
export type StreamerRow = z.infer<typeof streamerRowSchema>;

const hill = z.array(z.number().min(0).max(1));

export const streamerPageSchema = z.object({
    row: streamerRowSchema,
    /** Where he streams: "twitch", "kick". */
    sites: z.array(z.string()),
    /** His last recording. */
    last: z.object({ at: z.string(), durationSec: z.number() }).nullable(),
    recordings: z.number().int().nonnegative(),
    /** Whether he allows clips, in one sentence, with his own words when somebody found them. */
    may: z.object({
        say: z.string(),
        quote: z.string().nullable(),
        url: z.string().nullable(),
        /** The day on which he said it, and his words in English. */
        date: z.string().nullable().default(null),
        translation: z.string().nullable().default(null),
        /** How he said it: "speech", "comment" or "page", and the second of the video. */
        where: z.string().nullable().default(null),
        atSec: z.number().nullable().default(null),
    }),
    /** The best cut-out head of his newest clips. */
    face: clipCoverSchema.nullable(),
    /** A person does not want his head on the cards. */
    neverCutOut: z.boolean(),
    /** Other names of his that a person put to him: the one of his YouTube channel. */
    names: z.array(z.string()).default([]),
    /** Whether a note may name the viewer who clipped a moment of his (compilation.clippers). */
    namesClippers: z.boolean().default(false),
});
export type StreamerPage = z.infer<typeof streamerPageSchema>;

export const streamerRecordingSchema = z.object({
    recordingId: z.string(),
    title: z.string(),
    startedAt: z.string().nullable(),
    durationSec: z.number(),
    /** The hill of its chat, 0..1; null when nothing was loaded. */
    chat: hill.max(60).nullable(),
    moments: z.number().int().nonnegative(),
    clips: z.number().int().nonnegative(),
    /** "Only for subscribers", "the site takes it away in 2 days", or what the app does with it now. */
    note: z.string().nullable(),
});

/** What the app learned about one streamer from the answers of a person, each as a sentence that can be forgotten alone. */
export const learnedSchema = z.object({
    /** Goes back to `streamer.forget` as it is. */
    key: z.string(),
    kind: z.enum(["effect", "word", "camera"]),
    say: z.string(),
    /** What follows from it now, or null when nothing does yet. */
    so: z.string().nullable(),
});
export type Learned = z.infer<typeof learnedSchema>;

const streamers = z.object({ streamers: z.array(streamerRowSchema) });

export const watchMethods = [
    defineMethod({
        name: "streamers.list",
        params: z.object({}).strict(),
        result: streamers,
        doc: "The streamers of the side list, the watched ones first. Reads saved data only.",
        effect: "read",
    }),
    defineMethod({
        name: "streamer.watch",
        params: z
            .object({
                streamer: z.string().min(1),
                /** Absent: as it is. */
                after: z.enum(AFTER_STREAM).optional(),
                count: z.number().int().min(1).max(20).optional(),
                /** false takes him out of the side list. */
                watched: z.boolean().optional(),
            })
            .strict(),
        result: streamers,
        doc: "Says what happens by itself when a stream of him ends: nothing, find the moments, or make so many clips.",
        effect: "reversible",
    }),
    defineMethod({
        name: "streamer.get",
        params: z.object({ streamer: z.string().min(1) }).strict(),
        result: streamerPageSchema,
        doc: "The head of the page of one streamer: where he streams, whether he allows clips, and his face. Reads saved data only.",
        effect: "read",
    }),
    defineMethod({
        name: "streamer.recordings",
        params: z.object({ streamer: z.string().min(1) }).strict(),
        result: z.object({ recordings: z.array(streamerRecordingSchema) }),
        doc: "His recordings, the newest first, each with its hill and with what the app did with it. Reads saved data only.",
        effect: "read",
    }),
    defineMethod({
        name: "streamer.cutout",
        params: z.object({ streamer: z.string().min(1), never: z.boolean() }).strict(),
        result: streamerPageSchema,
        doc: "Never cut out the head of this streamer for a card, or take that back.",
        effect: "reversible",
    }),
    defineMethod({
        name: "streamer.join",
        params: z.object({ streamer: z.string().min(1), into: z.string().min(1) }).strict(),
        result: streamers,
        doc: "Says that this name is another one of the streamer `into`: his clips and recordings of both names stand together. No clip is changed.",
        effect: "reversible",
    }),
    defineMethod({
        name: "streamer.separate",
        params: z.object({ streamer: z.string().min(1) }).strict(),
        result: streamers,
        doc: "Takes streamer.join back for this name: it is a streamer of its own again.",
        effect: "reversible",
    }),
    defineMethod({
        name: "streamer.apart",
        params: z.object({ streamer: z.string().min(1), from: z.string().min(1) }).strict(),
        result: streamers,
        doc: "Says that these two names are two people, so the app does not ask again whether they are one.",
        effect: "reversible",
    }),
    defineMethod({
        name: "streamer.learned",
        params: z.object({ streamer: z.string().min(1) }).strict(),
        result: z.object({ learned: z.array(learnedSchema) }),
        doc: "What the app learned about this streamer from a person's answers: effects that were kept or taken out, words that were corrected, and where his camera stands.",
        effect: "read",
    }),
    defineMethod({
        name: "streamer.forget",
        params: z.object({ streamer: z.string().min(1), key: z.string().min(1) }).strict(),
        result: z.object({ learned: z.array(learnedSchema) }),
        doc: "Forgets one thing that was learned, named by its key. Clips that are made already stay as they are.",
        effect: "reversible",
    }),
] as const;
