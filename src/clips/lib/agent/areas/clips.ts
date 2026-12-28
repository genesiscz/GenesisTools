import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { MOMENTS_BY } from "../../reader/moments";
import type { AgentArea } from "../area";
import { clipMethods, effectMethods, range } from "../clip-methods";
import { clipHandle } from "../handle";
import { momentsOf, readFor } from "../moments";
import { prepareMany } from "../prepare-many";
import { clipIdOf, clipRows, type StartOptions, saidRows, startClip } from "../start";

/** The clips themselves: which there are, one to work on, and new ones. */
export const clipsArea: AgentArea = {
    name: null,
    about: "The clips on this Mac and new ones.",
    methods: [
        defineMethod({
            name: "list",
            params: z.object({ streamer: z.string().optional() }).strict(),
            result: z.unknown(),
            resultName:
                '{ n, id, title, streamer, seconds, state: "draft" | "picked" | "dropped" | "exported" | "clip", words, why? }[]',
            doc: "The clips on this Mac, the best prepared ones first; n is the number for open().",
            effect: "read",
        }),
        defineMethod({
            name: "open",
            params: z
                .object({
                    clip: z.union([z.string(), z.number().int().positive()]),
                    n: z.number().int().positive().optional(),
                })
                .strict(),
            positional: ["clip", "n"],
            result: z.unknown(),
            resultName: "Clip",
            doc: 'One clip to work on: open("some-streamer", 1), open(3) of the whole list, words of its title, a part of its id, or its movie.',
            effect: "read",
        }),
        defineMethod({
            name: "start",
            params: z
                .object({
                    source: z.string().min(1),
                    options: z
                        .object({
                            ...range,
                            streamer: z.string().optional(),
                            title: z.string().optional(),
                            language: z.string().optional(),
                            exact: z.boolean().optional(),
                            quality: z.string().optional(),
                            effects: z.boolean().optional(),
                        })
                        .strict()
                        .optional(),
                })
                .strict(),
            positional: ["source", "options"],
            result: z.unknown(),
            resultName: "Clip",
            doc: "Makes a clip and gives it: from a video file, the address of a clip (Twitch, Kick, YouTube), a part of a recording (its address with from and to in seconds, or a link to a second as said() gives it), or the id of a moment. With a file or a clip, from and to trim it. It loads, scans and lays out the clip and takes the effects that are clearly meant, which needs one to three minutes; { effects: false } only loads. The same source gives the same clip again.",
            effect: "reversible",
        }),
        defineMethod({
            name: "moments",
            params: z
                .object({
                    source: z.string().min(1),
                    options: z
                        .object({
                            ...range,
                            limit: z.number().int().min(1).max(50).optional(),
                            by: z.enum(MOMENTS_BY).optional(),
                            upload: z.string().url().optional(),
                            again: z.boolean().optional(),
                        })
                        .strict()
                        .optional(),
                })
                .strict(),
            positional: ["source", "options"],
            result: z.unknown(),
            resultName:
                "{ searched, recording, words, moments: { id, at, from, to, score, state, why, told? }[], more }",
            doc: 'The moments of a whole recording that are worth a clip, the best first, each with its reasons: give the recording\'s address, or a streamer for the newest one. start(id) makes the clip. The first search of a long recording takes minutes (from and to make it shorter) and is kept; { again: true } searches anew. { by: "words" } chooses by what is said, "signals" by what is seen and heard, "both" is usual. The words come from captions, also from the same evening on YouTube, which is searched ({ upload: address } names it); `words` says where they are from.',
            effect: "reversible",
        }),
        defineMethod({
            name: "read",
            params: z.object({ source: z.string().min(1) }).strict(),
            positional: ["source"],
            result: z.unknown(),
            resultName: "{ plan, command, read: what moments() gives, or null }",
            doc: "Claude Sonnet reads the words of a whole recording and chooses the moments that a stranger understands, each with a sentence why, a hook and, for a long story, the parts that tell it short. It uses the owner's Claude plan, so it reads only after he said yes: until then it answers the plan and the command that he types. What was read is kept.",
            effect: "reversible",
        }),
        defineMethod({
            name: "prepare",
            params: z
                .object({
                    source: z.string().min(1),
                    options: z
                        .object({ ...range, count: z.number().int().min(1).max(20).optional() })
                        .strict()
                        .optional(),
                })
                .strict(),
            positional: ["source", "options"],
            result: z.unknown(),
            resultName: "{ state, message, ready, failed, clips: rows of list() }",
            doc: "Makes several clips at once (5): finds the best moments of a recording, a streamer's newest recording or a folder of downloaded clips, and starts each one. It takes several minutes a clip. When it is stopped, the same call goes on where it was.",
            effect: "reversible",
        }),
        defineMethod({
            name: "said",
            params: z
                .object({
                    text: z.string().min(2),
                    options: z
                        .object({ streamer: z.string().optional(), limit: z.number().int().min(1).max(50).optional() })
                        .strict()
                        .optional(),
                })
                .strict(),
            positional: ["text", "options"],
            result: z.unknown(),
            resultName: "{ found, rows: { said, title, streamer, date, at, link }[] }",
            doc: "Where a streamer said something, in the saved transcripts, with a link to the second.",
            effect: "read",
        }),
    ],
    handles: [
        {
            name: "Clip",
            summary: "One clip. Every method reads the files anew, and every change can be undone.",
            methods: clipMethods,
        },
        {
            name: "Effect",
            summary: "One effect of a clip: what can be set, when it comes by itself, and why.",
            methods: effectMethods,
        },
    ],
    notes: [
        'Seconds are the clip\'s own: they count in the moment as it was cut from the stream and never move, also after a cut. Where the finished clip plays them at another second, the answer adds `plays`. strip, movie and sound take { clock: "result" } for seconds of the finished clip.',
        "Places and sizes are shares of the picture, 0 to 1 from the top left. Keep texts between 0.1 and 0.8 of the height and left of 0.82, because the apps lay their buttons over the rest.",
        "A good way to work: start or open, strip() of the whole clip, sound(), then trim to the moment, one hook, few effects, strip() of each changed part, check(), fix or allow each finding, export. Look after every change: a strip is worth more than any number.",
        "Every change answers what it did. { still: true } adds a picture, { dry: true } only shows what it would be and writes nothing. undo() takes a change back, compare() shows before and after.",
        "A speech model never starts from here: when words are missing, ask the owner.",
    ],
    calls: (eyes) => ({
        list: (options: { streamer?: string } = {}) => clipRows(options),
        open: (clip: string | number, n?: number) => clipHandle(clipIdOf(clip, n), eyes),
        start: async (source: string, options: StartOptions = {}) => {
            const { id, notes } = await startClip(source, options);

            for (const note of notes) {
                eyes.say(note);
            }

            return clipHandle(id, eyes);
        },
        moments: async (source: string, options: Parameters<typeof momentsOf>[1] = {}) => momentsOf(source, options),
        read: async (source: string) => readFor(source),
        prepare: async (source: string, options: { from?: number; to?: number; count?: number } = {}) =>
            prepareMany(source, options, eyes),
        said: async (text: string, options: { streamer?: string; limit?: number } = {}) => saidRows(text, options),
    }),
};
