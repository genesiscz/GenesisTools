import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { z } from "zod";
import { CLIP_PLATFORMS } from "../../../channels";
import { unreadableSchema } from "../../../clip-card";
import { planRowSchema } from "../../../publishers/post-place";
import { POST_GROUPS } from "../../../publishers/post-words";

const planCardSchema = z.object({
    clipId: z.string(),
    at: z.string(),
    group: z.enum(POST_GROUPS),
    usd: z.number(),
    rows: z.array(planRowSchema),
});

export const postPlanSchema = z.object({
    days: z.array(z.object({ day: z.string(), cards: z.array(planCardSchema) })),
    clock: z.object({ daemon: z.boolean(), armed: z.boolean(), paused: z.boolean() }),
    unreadable: z.array(unreadableSchema),
});

/** The methods of the page Posting and of the clock. */
export const postPlanMethods = <J extends z.ZodType>(job: J) =>
    [
        defineMethod({
            name: "post.plan",
            params: z.object({ from: z.string().optional(), to: z.string().optional() }),
            result: postPlanSchema,
            doc: "The posts by day as cards of one clip at one time: what waits and who keeps the time, what moves, what waits for the person and what is out. from and to are days as YYYY-MM-DD. Reads saved data only.",
            effect: "read",
        }),
        defineMethod({
            name: "post.due",
            params: z.object({ clipId: z.string(), platform: z.enum(CLIP_PLATFORMS) }).strict(),
            result: z.object({ job }),
            doc: "Sends a post that a person approved and whose time has come, from its record, as a job. It approves nothing: a post that is not due, that changed or that is more than 30 minutes late is not sent.",
            effect: "destructive",
            reaches: ["user"],
        }),
        defineMethod({
            name: "queue.alarm",
            params: z.object({}).strict(),
            result: z.object({ daemon: z.boolean(), tasks: z.array(z.string()) }),
            doc: `Starts ${toolCommand("daemon")} when it does not run, puts the task of the planned posts into it again, and answers what runs then. Only from a person.`,
            effect: "reversible",
        }),
    ] as const;
