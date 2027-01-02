import { definePowerPreset } from "./define";

/** Built-in presets. Their names cannot be redefined in the config, so a new name here can take one that is in use. */
export const BUILTIN_PRESETS = {
    off: definePowerPreset({ explain: "Never holds", holdWhen: [] }),
    "on-battery": definePowerPreset({ explain: "On battery", holdWhen: [{ on: "battery" }] }),
};

export type BuiltinPresetName = keyof typeof BUILTIN_PRESETS;

export function isBuiltinPreset(name: string): name is BuiltinPresetName {
    return Object.hasOwn(BUILTIN_PRESETS, name);
}
