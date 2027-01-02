import { CLIP_PAGE_SORTS, CLIP_RANGES } from "@app/video/clips/types";
import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import {
    browseClipSchema,
    browseHeadSchema,
    browseKnownSchema,
    browseSiteSchema,
    browseStreamSchema,
    refusedLineSchema,
    TAKE_WANTS,
    takeSchema,
} from "../../../browse/types";

const channel = z.object({ site: browseSiteSchema, channel: z.string().min(1) });

/** An address of the field, with what the site says of it, when the site was asked. */
export const addressSchema = z.object({
    kind: z.enum(["clip", "stream"]),
    url: z.string(),
    title: z.string(),
    thumbnail: z.string().nullable(),
    durationSec: z.number().nullable(),
    /** The clip on this Mac that was made of it, or null. */
    clipId: z.string().nullable(),
    /** Why nothing can be taken of it, or null. */
    locked: z.string().nullable(),
});
export type BrowseAddress = z.infer<typeof addressSchema>;

export const findAnswerSchema = z.object({
    /** What the field holds: a name (`found`), a channel to open (`open`), or addresses (`addresses`). */
    typed: z.enum(["empty", "name", "channel", "addresses"]),
    found: z.array(browseHeadSchema),
    /** A site that has no channel of the name, or that did not answer. */
    missing: z.array(z.object({ site: browseSiteSchema, why: z.string() })),
    open: channel.nullable(),
    addresses: z.array(addressSchema),
    refused: z.array(refusedLineSchema),
});
export type FindAnswer = z.infer<typeof findAnswerSchema>;

export const wantedItemSchema = z
    .object({
        url: z.string().min(1),
        title: z.string(),
        fromSec: z.number().nonnegative().optional(),
        toSec: z.number().positive().optional(),
    })
    .strict();

export const browseMethods = <J extends z.ZodType>(job: J) =>
    [
        defineMethod({
            name: "browse.known",
            params: z.object({}).strict(),
            result: z.object({ streamers: z.array(browseKnownSchema) }),
            doc: "The streamers that are known here, each with his channels on Twitch and Kick. Reads saved data only.",
            effect: "read",
        }),
        defineMethod({
            name: "browse.find",
            params: z.object({ input: z.string().max(20_000) }).strict(),
            result: findAnswerSchema,
            doc: "What the field holds. A name asks Twitch and Kick together and answers whom it found. The address of a channel answers that channel. Addresses of clips and streams, one in a line, answer each with its title.",
            effect: "read",
        }),
        defineMethod({
            name: "browse.clips",
            params: channel
                .extend({
                    range: z.enum(CLIP_RANGES).default("week"),
                    sort: z.enum(CLIP_PAGE_SORTS).default("views"),
                    cursor: z.string().nullable().default(null),
                })
                .strict(),
            result: z.object({
                head: browseHeadSchema.nullable(),
                clips: z.array(browseClipSchema),
                next: z.string().nullable(),
                partial: z.number().int().nullable(),
            }),
            doc: "One page of the clips that viewers made of a channel, with pictures, views and who clipped each. One request for each page, kept for five minutes. `next` is the cursor of the next page.",
            effect: "read",
        }),
        defineMethod({
            name: "browse.streams",
            params: channel.strict(),
            result: z.object({ head: browseHeadSchema.nullable(), streams: z.array(browseStreamSchema) }),
            doc: "The past streams of a channel, newest first. `locked` says why nothing can be taken of one; Twitch says it only for one at a time, with browse.locked.",
            effect: "read",
        }),
        defineMethod({
            name: "browse.locked",
            params: z.object({ site: browseSiteSchema, id: z.string().min(1) }).strict(),
            result: z.object({ locked: z.string().nullable() }),
            doc: "Whether a stream is closed, for instance for subscribers only. Asks the site.",
            effect: "read",
        }),
        defineMethod({
            name: "browse.play",
            params: z.object({ site: browseSiteSchema, id: z.string().min(1) }).strict(),
            result: z.object({ url: z.string() }),
            doc: "The movie of one clip on the site, to look at it without loading it. Asks the site once.",
            effect: "read",
        }),
        defineMethod({
            name: "browse.take",
            params: z
                .object({
                    want: z.enum([...TAKE_WANTS, "moments"]),
                    items: z.array(wantedItemSchema).min(1).max(60),
                    title: z.string().min(1).optional(),
                    format: z.string().min(1).default("16x9"),
                })
                .strict(),
            result: z.object({ takeId: z.string().nullable(), jobs: z.array(job) }),
            doc: "Takes what was chosen: clips as drafts (clips), drafts and one full video of them (video), a stretch of a stream from fromSec to toSec (part), or the moments of each stream (moments). One job with one part for each; only what was chosen is loaded.",
            effect: "reversible",
        }),
        defineMethod({
            name: "browse.takes",
            params: z.object({}).strict(),
            result: z.object({ takes: z.array(takeSchema) }),
            doc: "The last takes with the state of every part.",
            effect: "read",
        }),
        defineMethod({
            name: "browse.retry",
            params: z.object({ takeId: z.string().min(1), key: z.string().min(1) }).strict(),
            result: z.object({ job }),
            doc: "Takes one part again that failed. The others stay as they are.",
            effect: "reversible",
        }),
        defineMethod({
            name: "browse.watch",
            params: channel.strict(),
            result: z.object({ slug: z.string() }),
            doc: "Watches this channel: from now on its new streams are listed and their moments are found. A streamer who is not known here gets a page of his own.",
            effect: "reversible",
        }),
    ] as const;
