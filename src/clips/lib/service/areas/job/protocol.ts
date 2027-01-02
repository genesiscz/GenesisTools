import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";
import { actorSchema } from "../../../decision";
import { askSchema } from "../today/ask";

/** Why a job does not run now. It is computed at each look; only what a site told the job is saved with it. */
export const waitSchema = z.object({
    code: z.enum(["turn", "paused", "time", "account", "offline", "hours", "power", "disk", "program", "person"]),
    /** For a person: "The Claude account is full. It is asked again at 03:40." */
    say: z.string(),
    until: z.string().nullable(),
});
export type Wait = z.infer<typeof waitSchema>;

export const stepSchema = z.object({ at: z.number().int(), of: z.number().int(), text: z.string() });

const count = z.number().int().nonnegative();

/** The foot of the side list. */
export const workSchema = z.object({
    running: count,
    waiting: count,
    needsYou: count,
    /** One line: "Cuts clip 3 of 8 of streamer-a". */
    say: z.string(),
    /** 0..1 of what runs; null while nothing measures it. */
    share: z.number().min(0).max(1).nullable(),
    paused: z.boolean(),
    /** After "Stop all", until the last program has ended: the window says "Stopping…" and not "stopped". */
    stopping: z.boolean(),
});
export type Work = z.infer<typeof workSchema>;

/** One row of "At work". */
export const workRowSchema = <J extends z.ZodType>(job: J) =>
    z.object({
        job,
        by: actorSchema,
        /** Put first by a person, or he waits for it. */
        first: z.boolean(),
        /** It runs when nothing else is to do. */
        idle: z.boolean(),
        step: stepSchema.nullable(),
        /** Null for a job that runs or ended. */
        waits: waitSchema.nullable(),
        /** Seconds that are left, or null when nothing was counted. */
        leftSec: z.number().nullable(),
        /** "Nothing moved for 9 minutes." */
        stuck: z.string().nullable(),
        /** The words of the site or of the program about a failure: "What Kick said". */
        detail: z.string().nullable(),
    });

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u, "a time such as 23:00");
const hours = z
    .object({ from: time, to: time })
    .refine(({ from, to }) => from !== to, { message: "The night ends at another time than it begins" })
    .nullable();
const days = z.number().int().min(1).max(365);

/** The limits of the work that nobody asked for by name (auto.ts). "Stop all" is no limit: that is queue.pause. */
const nightLimits = z.object({
    /** Null: at any time of the day. */
    hours,
    awayMin: z.number().int().min(1).max(240),
    /** With so many clips of a streamer undecided, his next recording gets its moments and no clips. */
    waiting: z.number().int().min(1).max(200),
    keepFreeGb: z.number().int().min(1).max(2000),
    /** The app's own work runs on mains, or on a battery above so many percent. Null: on any power. */
    batteryAbove: z.number().int().min(5).max(95).nullable(),
    /** In percent of what this Mac can do at once; a hot Mac counts as busy. Null: also on a busy one. */
    mostLoad: z.number().int().min(50).max(1000).nullable(),
    dropDays: days,
    outDays: days,
});
export const nightSchema = nightLimits.extend({
    /** What the numbers mean now, for the settings. */
    say: z.string(),
});

export const jobMethods = <J extends z.ZodType>(job: J) =>
    [
        defineMethod({
            name: "work.get",
            params: z.object({}).strict(),
            result: workSchema,
            doc: "What the app does now, in one line. The event changed { what: 'work' } says when to read it again.",
            effect: "read",
        }),
        defineMethod({
            name: "work.list",
            params: z.object({}).strict(),
            result: z.object({
                paused: z.boolean(),
                stopping: z.boolean(),
                /** Another program works with the whole Mac now: "Meetings separates voices". */
                program: z.string().nullable(),
                /** What works beside the jobs, for a page or by itself: "Loads more of a clip". */
                beside: z.array(z.string()).default([]),
                rows: z.array(workRowSchema(job)),
                asks: z.array(askSchema),
            }),
            doc: "Every job in the order in which it runs: what runs, what waits and why, and the last ones that ended.",
            effect: "read",
        }),
        defineMethod({
            name: "job.first",
            params: z.object({ jobId: z.string().min(1) }).strict(),
            result: z.object({ job }),
            doc: "Puts a waiting job before all others, and makes it the job of whoever asks: no hour of the night holds it.",
            effect: "reversible",
        }),
        defineMethod({
            name: "job.again",
            params: z.object({ jobId: z.string().min(1) }).strict(),
            result: z.object({ job }),
            doc: "Starts a job again that failed or was stopped. A post is never started again this way.",
            effect: "reversible",
        }),
        defineMethod({
            name: "queue.pause",
            params: z.object({ paused: z.boolean() }).strict(),
            result: workSchema,
            doc: "Stop all, and Go on. Every program and every load ends within two seconds, also what a page asked for, what is finished stays, and Go on takes each job up where it stood. Only a post that was sent already goes on, and the chat of a stream that runs now. It stays stopped after a restart. Go on is the word of a person.",
            effect: "reversible",
        }),
        defineMethod({
            name: "night.get",
            params: z.object({}).strict(),
            result: nightSchema,
            doc: "When the app works by itself: the hours, how long nobody touched the Mac, and how much of the disk it leaves free.",
            effect: "read",
        }),
        defineMethod({
            name: "night.set",
            params: nightLimits.partial().strict(),
            result: nightSchema,
            doc: "Changes these limits. What is left out stays as it is. Only from a person, because it decides when the app works on his Mac.",
            effect: "reversible",
        }),
    ] as const;
