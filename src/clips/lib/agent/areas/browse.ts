import { CLIP_PAGE_SORTS, CLIP_RANGES } from "@app/video/clips/types";
import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { readTyped } from "../../browse/input";
import { takeInService } from "../../browse/service-call";
import { BrowseSources } from "../../browse/sources";
import { listTakes } from "../../browse/takes";
import { browseSiteSchema, TAKE_WANTS } from "../../browse/types";
import { wantedItemSchema } from "../../service/areas/browse/protocol";
import type { AgentArea } from "../area";

const channel = z.object({ site: browseSiteSchema, channel: z.string().min(1) });
const sources = new BrowseSources();

/** The channels of Twitch and Kick: their clips and streams, and taking some of them. */
export const browseArea: AgentArea = {
    name: "browse",
    about: "The channels of Twitch and Kick: whom a name belongs to, the clips of viewers and the past streams of a channel, and taking the chosen ones as drafts or as one full video.",
    notes: ["A list is one request for a page. take() loads only what you name; ask the person before you take many."],
    methods: [
        defineMethod({
            name: "find",
            params: z.object({ input: z.string().min(1) }).strict(),
            positional: ["input"],
            result: z.unknown(),
            resultName: "{ found: { site, channel, name, followers }[], missing } or the address as it was read",
            doc: "Whom Twitch and Kick have of a name. An address of a channel or addresses of clips are read as they are.",
            effect: "read",
        }),
        defineMethod({
            name: "clips",
            params: z
                .object({
                    options: channel
                        .extend({
                            range: z.enum(CLIP_RANGES).optional(),
                            sort: z.enum(CLIP_PAGE_SORTS).optional(),
                            cursor: z.string().optional(),
                        })
                        .strict(),
                })
                .strict(),
            positional: ["options"],
            result: z.unknown(),
            resultName:
                "{ clips: { id, url, title, views, durationSec, creator, createdAt, clipId }[], next, partial }",
            doc: "One page of the clips of viewers. clipId is the clip on this Mac that was made of it.",
            effect: "read",
        }),
        defineMethod({
            name: "streams",
            params: z.object({ options: channel.strict() }).strict(),
            positional: ["options"],
            result: z.unknown(),
            resultName: "{ id, url, title, startedAt, durationSec, locked, here }[]",
            doc: "The past streams of a channel, newest first.",
            effect: "read",
        }),
        defineMethod({
            name: "take",
            params: z
                .object({
                    options: z
                        .object({
                            want: z.enum([...TAKE_WANTS, "moments"]),
                            items: z.array(wantedItemSchema).min(1),
                            title: z.string().optional(),
                            format: z.string().optional(),
                        })
                        .strict(),
                })
                .strict(),
            positional: ["options"],
            result: z.unknown(),
            resultName: "{ takeId, jobs }",
            doc: "Loads the chosen ones in the service: drafts (clips), one full video of them (video), a part of a stream (part, with fromSec and toSec) or the moments of streams (moments).",
            effect: "reversible",
        }),
        defineMethod({
            name: "takes",
            params: z.object({}).strict(),
            result: z.unknown(),
            resultName: "{ id, want, video, items: { title, state, clipId, error }[] }[]",
            doc: "What was taken lately, part by part.",
            effect: "read",
        }),
    ],
    calls: () => ({
        find: async (input: string) => {
            const typed = readTyped(input);
            return typed.kind === "name" ? await sources.find(typed.name) : typed;
        },
        clips: async (options: z.infer<typeof channel> & Record<string, unknown>) => {
            const {
                site,
                channel: name,
                range,
                sort,
                cursor,
            } = z
                .object({
                    site: browseSiteSchema,
                    channel: z.string(),
                    range: z.enum(CLIP_RANGES).default("week"),
                    sort: z.enum(CLIP_PAGE_SORTS).default("views"),
                    cursor: z.string().nullable().default(null),
                })
                .parse(options);
            return await sources.clips({ site, channel: name, range, sort, cursor });
        },
        streams: async (options: z.infer<typeof channel>) => await sources.streams(options.site, options.channel),
        take: async (options: Record<string, unknown>) => await takeInService(options),
        takes: () => listTakes(),
    }),
};
