/** Every setting of the `words` and `models` groups, in the order a settings page shows them. Loads nothing. */
export const MODEL_SETTING_KEYS = [
    "words.witness",
    "words.cutLines",
    "models.access",
    "models.account",
    "models.name",
    "models.runs",
    "models.log",
] as const;
export type ModelSettingKey = (typeof MODEL_SETTING_KEYS)[number];
