import { defineMethod } from "@genesiscz/utils/api-descriptor";
import { z } from "zod";

/** The page "Who does what": one row for each kind of work, in the order of the page. */
export const WHO_JOBS = ["words", "look", "titles", "script", "voice", "pictures", "motion"] as const;
export type WhoJob = (typeof WHO_JOBS)[number];

export const whoChoiceSchema = z.object({
    /** Goes back to who.set as it is. */
    id: z.string(),
    /** "This Mac", "Claude Sonnet 5.6". */
    title: z.string(),
    /** The name of the account in GenesisTools; null for this Mac. */
    account: z.string().nullable(),
    /** `plan`: it uses up a subscription that he pays anyway. */
    costs: z.enum(["free", "plan", "money"]),
    /** "free", "in your plan", "$0.10 for a second". */
    price: z.string(),
    /** What comes with it, as a sentence: a voice that must not be published. */
    note: z.string().nullable(),
});
export type WhoChoice = z.infer<typeof whoChoiceSchema>;

export const whoRowSchema = z.object({
    job: z.enum(WHO_JOBS),
    /** Null: nobody does it. */
    now: whoChoiceSchema.nullable(),
    /** Why nobody does it, or what stands in the way of the one who should: "Off, because your limit is $0". */
    why: z.string().nullable(),
    /** One choice or none: there is nothing to choose, and the window draws no menu. */
    choices: z.array(whoChoiceSchema),
    /** Whether `choice: null` is an answer. */
    mayBeNobody: z.boolean(),
});
export type WhoRow = z.infer<typeof whoRowSchema>;

export const spendSchema = z.object({
    /** What the AI layer of GenesisTools may spend. 0: nothing. */
    limitUsd: z.number().nonnegative(),
    /** What was spent or is held since the limit was set. */
    usedUsd: z.number().nonnegative(),
    /** When it was set; null when nobody ever did. It does not begin anew with a month. */
    since: z.string().nullable(),
});

const who = z.object({ rows: z.array(whoRowSchema), spend: spendSchema });

/** Files of one kind that belong to one streamer. */
export const diskPartSchema = z.object({
    count: z.number().int().nonnegative(),
    bytes: z.number().nonnegative(),
    /** For "Show the folder": the Finder opens and selects these. */
    folders: z.array(z.string()),
});

export const diskRowSchema = z.object({
    /** Null: clips and recordings of nobody. */
    streamer: z.string().nullable(),
    name: z.string().nullable(),
    bytes: z.number().nonnegative(),
    /** Without the proof pictures. */
    clips: diskPartSchema,
    recordings: diskPartSchema,
    /** Pictures and movies that show an agent or a person what a change does. They are made again when somebody asks. */
    proofs: diskPartSchema,
});
export type DiskRow = z.infer<typeof diskRowSchema>;

const oldMovies = z.object({
    on: z.boolean(),
    /** How many movies would go now. */
    count: z.number().int().nonnegative(),
    bytes: z.number().nonnegative(),
    dropDays: z.number().int(),
    outDays: z.number().int(),
});

export const settingsMethods = [
    defineMethod({
        name: "who.get",
        params: z.object({}).strict(),
        result: who,
        doc: "Who does each kind of work, who else could, and what it costs. The accounts, models and prices are those of GenesisTools.",
        effect: "read",
    }),
    defineMethod({
        name: "who.set",
        params: z
            .object({
                job: z.enum(WHO_JOBS),
                choice: z.string().min(1).nullable(),
                /** Needed for a choice that is not free, after the person saw its price. */
                confirmed: z.literal(true).optional(),
            })
            .strict(),
        result: who,
        doc: "Chooses who does a kind of work. A choice that costs money or uses a plan needs confirmed: true, which only a person gives.",
        effect: "reversible",
    }),
    defineMethod({
        name: "who.limit",
        params: z.object({ usd: z.number().min(0).max(1000), confirmed: z.literal(true) }).strict(),
        result: who,
        doc: "What the app may spend from now on. Only a person changes it, and each payment is still asked for on its own.",
        effect: "reversible",
    }),
    defineMethod({
        name: "disk.get",
        params: z.object({}).strict(),
        result: z.object({
            /** The largest first. */
            streamers: z.array(diskRowSchema),
            /** What belongs to no streamer: sounds, pictures of styles, videos of the Studio. */
            other: diskPartSchema,
            bytes: z.number().nonnegative(),
            freeBytes: z.number().nonnegative(),
            folder: z.string(),
            /** The movies of dropped clips and of clips that are out, which the app can load again. */
            oldMovies,
        }),
        doc: "How much of the disk the clips, the recordings and the proof pictures of each streamer use, and what the clean-up of old movies would free. Nothing is deleted here.",
        effect: "read",
    }),
    defineMethod({
        name: "disk.clean",
        params: z.object({ on: z.boolean() }).strict(),
        result: oldMovies,
        doc: "Switches the clean-up of old movies on or off. On, the app removes the movie of a dropped clip after dropDays and of a clip that is out after outDays, once a day, and only a movie that can be loaded again from its site. Only a person switches it, because it deletes.",
        effect: "reversible",
    }),
] as const;
