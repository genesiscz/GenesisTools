import type { z } from "zod";
import { settingsReportSchema } from "../settings/report-schema";
import { MODEL_SETTING_KEYS } from "./setting-keys";

export const modelSettingsReportSchema = settingsReportSchema(MODEL_SETTING_KEYS);
export type ModelSettingsReport = z.infer<typeof modelSettingsReportSchema>;
export type ModelSettingRow = ModelSettingsReport["settings"][number];
