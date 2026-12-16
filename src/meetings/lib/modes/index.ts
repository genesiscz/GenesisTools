import type { SuggestInputs } from "../suggest";
import { defineMeetingsMode } from "./catalog";
import { legacyParts, planWithExistingRules } from "./legacy";

export { defineMeetingsMode, substitute } from "./catalog";

const initial = defineMeetingsMode({ parts: legacyParts });
const automatic = defineMeetingsMode({ parts: legacyParts });
export const modes = Object.freeze({
    legacy: initial,
    guarded: defineMeetingsMode({ parts: { ...legacyParts, identity: "guarded", assign: "guarded" } }),
    automatic,
    "three-pass": defineMeetingsMode({ ...automatic, review: "blind-expert" }),
});
export type ModeName = keyof typeof modes;
export function planMeeting(inputs: SuggestInputs, mode: ModeName = "legacy") {
    if (!Object.hasOwn(modes, mode)) {
        throw new Error("Unknown meeting mode");
    }
    return planWithExistingRules({ ...inputs, attributionMode: modes[mode].parts.assign });
}
