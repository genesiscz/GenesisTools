/** Planning a week: its settings and what the two methods answer. Only zod: the web bundle loads the method table. */
import { z } from "zod";

export const WEEK_LIMITS = {
    defaultHours: { min: 0.25, max: 12 },
    keepFree: { min: 0, max: 80 },
} as const;

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "a local time as HH:MM");

/** `machine.week` in the machine file. A missing key takes its default. 1 is Monday. */
export const weekSettingsSchema = z.object({
    from: clock.optional(),
    to: clock.optional(),
    days: z.array(z.number().int().min(1).max(7)).min(1).optional(),
    defaultHours: z.number().min(WEEK_LIMITS.defaultHours.min).max(WEEK_LIMITS.defaultHours.max).optional(),
    keepFree: z.number().int().min(WEEK_LIMITS.keepFree.min).max(WEEK_LIMITS.keepFree.max).optional(),
    calendars: z.array(z.string()).optional(),
});

export interface WeekSettings {
    /** The hours of a work day, local time. */
    from: string;
    to: string;
    days: number[];
    /** The hours of an item with no estimate. */
    defaultHours: number;
    /** The share of each day, in percent, that no item is planned into. */
    keepFree: number;
    /** The calendars whose events count as meetings; none named: all of them. */
    calendars: string[];
}

export const DEFAULT_WEEK_SETTINGS: WeekSettings = {
    from: "09:00",
    to: "17:00",
    days: [1, 2, 3, 4, 5],
    defaultHours: 1,
    keepFree: 20,
    calendars: [],
};

export function resolveWeekSettings(written: z.output<typeof weekSettingsSchema> | undefined): WeekSettings {
    return { ...DEFAULT_WEEK_SETTINGS, ...written };
}

const hours = z.number();

const proposalSchema = z.object({
    ref: z.string(),
    title: z.string(),
    project: z.string(),
    severity: z.string().nullable(),
    /** The due day the item has already; null when the plan gives it one. */
    ownDue: z.string().nullable(),
    start: z.string(),
    due: z.string(),
    hours,
    /** The hours of each day the item is planned into. */
    days: z.array(z.object({ day: z.string(), hours })),
    why: z.string(),
});

export const weekResultSchema = z.object({
    today: z.string(),
    monday: z.string(),
    days: z.array(
        z.object({
            day: z.string(),
            past: z.boolean(),
            /** null when the calendar was not read; free and room are null only when it did not answer. */
            meetings: z.object({ count: z.number().int(), hours }).nullable(),
            /** Working hours less meetings, from now on. */
            free: hours.nullable(),
            /** Hours of items that stand in the day already. */
            standing: hours,
            /** What is left for proposals, after the share that stays free. */
            room: hours.nullable(),
        })
    ),
    proposals: z.array(proposalSchema),
    left: z.array(z.object({ ref: z.string(), title: z.string(), why: z.string() })),
    standing: z.array(z.object({ ref: z.string(), title: z.string(), day: z.string(), hours })),
    /** Open items of the owner with no severity and no due day, which the plan leaves alone. */
    unranked: z.number().int(),
    calendar: z.object({
        state: z.enum(["read", "without", "blocked"]),
        reason: z.string().nullable(),
        fix: z.string().nullable(),
        /** The calendars that had an event in this week. */
        seen: z.array(z.string()),
    }),
    settings: z.object({
        from: z.string(),
        to: z.string(),
        days: z.array(z.number()),
        defaultHours: hours,
        keepFree: z.number(),
        calendars: z.array(z.string()),
    }),
});
export type WeekResult = z.output<typeof weekResultSchema>;
export type WeekProposal = WeekResult["proposals"][number];

export const weekAcceptResultSchema = z.object({
    items: z.array(
        z.object({
            ref: z.string(),
            start: z.string(),
            due: z.string(),
            /** What an undo puts back; null means the item had none. */
            before: z.object({ start: z.string().nullable(), due: z.string().nullable() }),
        })
    ),
});
export type WeekAcceptResult = z.output<typeof weekAcceptResultSchema>;
