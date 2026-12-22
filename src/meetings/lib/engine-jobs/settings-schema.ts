import type { z } from "zod";
import { settingsReportSchema } from "../settings/report-schema";

export const ENGINE_SETTING_KEYS = [
    "engine.afterRecording",
    "sources.recorder.words.afterRecording",
    "engine.afterAnswers",
    "engine.otherMeetings",
    "engine.onBattery",
    "engine.afterFinish",
    "meetings.voices.witnesses",
    "meetings.voices.unknown",
] as const;
export type EngineSettingKey = (typeof ENGINE_SETTING_KEYS)[number];

export const engineSettingsReportSchema = settingsReportSchema(ENGINE_SETTING_KEYS);
export type EngineSettingsReport = z.infer<typeof engineSettingsReportSchema>;
export type EngineSettingRow = EngineSettingsReport["settings"][number];
