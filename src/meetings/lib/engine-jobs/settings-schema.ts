import { z } from "zod";

export const ENGINE_SETTING_KEYS = ["engine.afterRecording", "engine.onBattery"] as const;
export type EngineSettingKey = (typeof ENGINE_SETTING_KEYS)[number];

const words = { title: z.string(), description: z.string() };
const engineSettingRowSchema = z.object({
    key: z.enum(ENGINE_SETTING_KEYS),
    ...words,
    /** What runs now. */
    value: z.string().optional(),
    from: z.enum(["project", "global", "default"]),
    /** A saved value this version does not know; `value` is what runs in its place. */
    unknown: z.string().optional(),
    /** What each level saves; absent when nothing is. */
    saved: z.object({ project: z.string().optional(), global: z.string().optional() }),
    /** What runs when no level saves one. */
    fallback: z.string().optional(),
    /** The values to pick from. */
    choices: z.array(z.object({ id: z.string(), ...words })).optional(),
});

export const engineSettingsReportSchema = z.object({
    project: z.string().optional(),
    settings: z.array(engineSettingRowSchema),
});
export type EngineSettingRow = z.infer<typeof engineSettingRowSchema>;
export type EngineSettingsReport = z.infer<typeof engineSettingsReportSchema>;
