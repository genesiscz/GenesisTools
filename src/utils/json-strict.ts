/**
 * Strict JSON (no comments, no trailing commas) without loading comment-json, for a process that pays for every import:
 * the hook's thin client to the GenesisTools service. Importing `./json` costs about 5 ms more there (three runs on
 * 2026-12-02: 11.8, 4.7 and 4.8 ms). Everything else uses `SafeJSON` from `./json`, whose `{ strict: true }` path
 * is the same native call.
 */
export const StrictJSON = {
    parse(text: string): unknown {
        // biome-ignore lint/style/noRestrictedGlobals: this module is the light strict entry point SafeJSON's strict path also uses
        return JSON.parse(text);
    },
    stringify(value: unknown): string {
        // biome-ignore lint/style/noRestrictedGlobals: this module is the light strict entry point SafeJSON's strict path also uses
        return JSON.stringify(value);
    },
};
