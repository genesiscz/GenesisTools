/** A routine: what it tells, when, and where. Only zod: the web bundle loads the method table. */
import { z } from "zod";

/**
 * The lists of the work store that a routine can read. `found:<integration>` narrows `found` to one integration, and
 * `untouched:<days>` sets after how many days an untouched find is listed (7 when not given).
 */
export const ROUTINE_READS = [
    "today",
    "waits-for-me",
    "waits-for-others",
    "found",
    "done-today",
    "last-time",
    "untouched",
    "week",
] as const;
export type RoutineListName = (typeof ROUTINE_READS)[number];

/** The inbox, a note in the vault, and the channels of `tools notify`. */
export const ROUTINE_TARGETS = ["inbox", "note", "system", "phone", "telegram", "say"] as const;
export type RoutineTarget = (typeof ROUTINE_TARGETS)[number];

export const routineReadSchema = z
    .string()
    .regex(
        new RegExp(`^(${ROUTINE_READS.join("|")}|found:[a-z0-9-]+|untouched:[1-9]\\d{0,2})$`),
        `one of ${ROUTINE_READS.join(", ")}, found:<integration>, untouched:<days>`
    )
    .meta({ examples: ["today"] });
export const routineClockSchema = z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "a local time as HH:MM")
    .meta({ examples: ["08:30"] });
/** 1 is Monday. */
export const routineDaysSchema = z.array(z.number().int().min(1).max(7)).min(1);
export const routineMinutesSchema = z.number().int().min(5).max(120);

/** A list or a target that a hand edit names twice stands once, so nothing is told twice. */
const once = <T>(values: T[]) => [...new Set(values)];

const whenSchema = z.discriminatedUnion("kind", [
    /** Absent days: every day. */
    z.strictObject({ kind: z.literal("clock"), at: routineClockSchema, days: routineDaysSchema.optional() }),
    z.strictObject({ kind: z.literal("meeting"), minutesBefore: routineMinutesSchema }),
]);

/** A row of `routines` in integrations.json that a person edits, never code. */
export const routineSchema = z
    .strictObject({
        label: z.string().min(1),
        enabled: z.boolean().default(false),
        when: whenSchema,
        reads: z.array(routineReadSchema).min(1).transform(once),
        deliver: z.array(z.enum(ROUTINE_TARGETS)).min(1).transform(once),
        /** The owner's words that an agent acted on when it last changed this row. */
        ownerSaid: z.strictObject({ words: z.string(), at: z.iso.datetime() }).optional(),
    })
    .refine(({ when, reads }) => when.kind === "meeting" || !reads.includes("last-time"), {
        message: "last-time is about the meeting that comes next, so it needs minutesBefore",
        path: ["reads"],
    });
export type Routine = z.output<typeof routineSchema>;

const WORKDAYS = [1, 2, 3, 4, 5];

/** What a Mac offers before anybody edits the file. All are off. A row of the file with the same id replaces one whole. */
export const DEFAULT_ROUTINES: Readonly<Record<string, Routine>> = {
    morning: {
        label: "Today",
        enabled: false,
        when: { kind: "clock", at: "08:30", days: WORKDAYS },
        reads: ["today", "waits-for-me"],
        deliver: ["inbox"],
    },
    shutdown: {
        label: "Evening shutdown",
        enabled: false,
        when: { kind: "clock", at: "17:30", days: WORKDAYS },
        reads: ["done-today", "today"],
        deliver: ["inbox"],
    },
    promises: {
        label: "What you said you would do",
        enabled: false,
        when: { kind: "clock", at: "13:00", days: WORKDAYS },
        reads: ["found:meetings"],
        deliver: ["inbox"],
    },
    waiting: {
        label: "Who you wait for",
        enabled: false,
        when: { kind: "clock", at: "10:00", days: [2, 4] },
        reads: ["waits-for-others"],
        deliver: ["inbox"],
    },
    "meeting-prep": {
        label: "Before the meeting",
        enabled: false,
        when: { kind: "meeting", minutesBefore: 15 },
        reads: ["last-time"],
        deliver: ["inbox"],
    },
    "plan-week": {
        label: "Plan your week",
        enabled: false,
        when: { kind: "clock", at: "08:00", days: [1] },
        reads: ["week"],
        deliver: ["inbox"],
    },
    forgotten: {
        label: "Found and forgotten",
        enabled: false,
        when: { kind: "clock", at: "15:00", days: [5] },
        reads: ["untouched"],
        deliver: ["inbox"],
    },
};

/** On the wire a routine is flat, so each key is one flag of the CLI. */
export const routineRowSchema = z.object({
    id: z.string(),
    label: z.string(),
    enabled: z.boolean(),
    /** A local time; null for a routine that comes before a meeting. */
    at: z.string().nullable(),
    /** null: every day, or before a meeting. */
    days: z.array(z.number()).nullable(),
    minutesBefore: z.number().nullable(),
    reads: z.array(z.string()),
    deliver: z.array(z.enum(ROUTINE_TARGETS)),
    lastRun: z.string().nullable(),
    outcome: z.string().nullable(),
    /** Why it tells nothing: the last failure, or a row of the file that does not parse. */
    problem: z.string().nullable(),
});
export type RoutineRow = z.output<typeof routineRowSchema>;

export const routinesResultSchema = z.object({
    scheduled: z.boolean().nullable(),
    routines: z.array(routineRowSchema),
});
export type RoutinesResult = z.output<typeof routinesResultSchema>;

export const routineSetResultSchema = z.object({ routine: routineRowSchema, file: z.string() });
export type RoutineSetResult = z.output<typeof routineSetResultSchema>;

export const ROUTINE_OUTCOMES = ["told", "nothing-to-tell", "failed", "blocked", "preview"] as const;

export const routinesRunResultSchema = z.object({
    dryRun: z.boolean(),
    reports: z.array(
        z.object({
            routine: z.string(),
            outcome: z.enum(ROUTINE_OUTCOMES),
            /** Where it arrived. */
            to: z.array(z.enum(ROUTINE_TARGETS)),
            problem: z.string().nullable(),
            fix: z.string().nullable(),
            /** What it says. */
            text: z.string().nullable(),
        })
    ),
});
export type RoutinesRunResult = z.output<typeof routinesRunResultSchema>;
