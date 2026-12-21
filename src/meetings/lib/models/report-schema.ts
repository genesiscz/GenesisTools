import { z } from "zod";
import { MODEL_SETTING_KEYS } from "./setting-keys";

const words = { title: z.string(), description: z.string() };
const modelSettingRowSchema = z.object({
    key: z.enum(MODEL_SETTING_KEYS),
    ...words,
    /** What runs now; absent for a model nobody named. */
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
});

export const modelSettingsReportSchema = z.object({
    project: z.string().optional(),
    settings: z.array(modelSettingRowSchema),
});
export type ModelSettingRow = z.infer<typeof modelSettingRowSchema>;
export type ModelSettingsReport = z.infer<typeof modelSettingsReportSchema>;
