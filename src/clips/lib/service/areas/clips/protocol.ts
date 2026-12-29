import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { clipCardSchema, unreadableSchema } from "../../../clip-card";

const id = z.string().min(1);
const card = z.object({ clip: clipCardSchema });

export const clipsMethods = <J extends z.ZodType>(job: J) =>
    [
        defineMethod({
            name: "clip.list",
            params: z.object({}).strict(),
            result: z.object({ clips: z.array(clipCardSchema), unreadable: z.array(unreadableSchema) }),
            doc: "Every clip as a card, the newest first, and the clip files that this version cannot read.",
            effect: "read",
        }),
        defineMethod({
            name: "clip.add",
            params: z
                .object({
                    /** The whole path of a movie on this Mac. */
                    path: z.string().startsWith("/", { error: "Give the whole path of the file" }).optional(),
                    url: z.string().min(1).optional(),
                    streamer: id.optional(),
                })
                .strict()
                .refine(({ path, url }) => (path === undefined) !== (url === undefined), {
                    error: "Give either a file or an address",
                }),
            result: z.object({ job }),
            doc: "Makes a kept clip of a movie on this Mac (at most 10 minutes) or of the address of a clip, and then does its usual steps as a job `prepare`. result.clipId of the job is the clip. The file stays where it is and is copied. The address of a whole recording answers a job `recording.open`, whose result.vodId is the recording.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.decide",
            params: z.object({ clipId: id, is: z.enum(["kept", "dropped"]).nullable() }).strict(),
            result: card,
            doc: "Keeps a clip, drops it, or takes that back with null. Dropping deletes nothing.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.cover",
            params: z
                .object({
                    clipId: id,
                    poster: z.boolean(),
                })
                .strict(),
            result: card,
            doc: "Not this face (poster: true) shows the poster in the place of the cut-out head. poster: false uses the cut-out, also one that the check held back.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.movie.find",
            params: z.object({ clipId: id, path: z.string().min(1) }).strict(),
            result: card,
            doc: "The file that a person chose is the movie of this clip, which was moved or deleted. A copy takes its place; one of another length is refused. The card has `missing: null` afterwards.",
            effect: "reversible",
        }),
        defineMethod({
            name: "clip.movie.load",
            params: z.object({ clipId: id }).strict(),
            result: z.object({ job }),
            doc: "Loads the movie of this clip again from its site: one that is gone (`missing`) or one that lost parts (`lost`). The edit stays; a movie that lost parts is scanned again afterwards. Refused with a sentence when their `canLoad` is false.",
            effect: "reversible",
        }),
    ] as const;
