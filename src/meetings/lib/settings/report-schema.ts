import { z } from "zod";

const words = { title: z.string(), description: z.string() };

/**
 * The report of a group of settings that a project can override: what runs, where it comes from and what to pick from,
 * with the words for a person. Every door shows these rows, so a new group of settings names its keys and no new shape.
 */
export function settingsReportSchema<const Keys extends readonly [string, ...string[]]>(keys: Keys) {
    return z.object({
        project: z.string().optional(),
        settings: z.array(
            z.object({
                key: z.enum(keys),
                ...words,
                /** What runs now; absent when nobody named a value and the code has no default. */
                value: z.string().optional(),
                from: z.enum(["project", "global", "default"]),
                /** A saved value this version does not know; `value` is what runs in its place. */
                unknown: z.string().optional(),
                /** What each level saves; absent when nothing is. */
                saved: z.object({ project: z.string().optional(), global: z.string().optional() }),
                /** What runs when no level saves one. */
                fallback: z.string().optional(),
                /** The values to pick from; absent for free text. */
                choices: z.array(z.object({ id: z.string(), ...words })).optional(),
            })
        ),
    });
}
