import type { SuggestInputs } from "../../suggest";
import { defineMeetingsMode } from "./catalog";
import { legacyParts, planWithExistingRules } from "./legacy";

export { defineMeetingsMode, substitute } from "./catalog";

const initial = defineMeetingsMode({ parts: legacyParts });
const guarded = defineMeetingsMode({ parts: { ...legacyParts, identity: "guarded", assign: "guarded" } });
const automatic = defineMeetingsMode({
    parts: {
        ...guarded.parts,
        observe: "stored-ocr",
        terms: "contextual",
        review: "consequential",
        publish: "extract",
    },
});
export const modes = Object.freeze({
    legacy: initial,
    guarded,
    automatic,
    "three-pass": defineMeetingsMode({ ...automatic, review: "blind-expert" }),
});
export type ModeName = keyof typeof modes;
export function planMeeting(inputs: SuggestInputs, mode: ModeName = "legacy") {
    if (!Object.hasOwn(modes, mode)) {
        throw new Error("Unknown meeting mode");
    }
    const { parts } = modes[mode];
    return planWithExistingRules({
        ...inputs,
        attributionMode: parts.assign,
        materialReview: parts.review === "consequential",
    });
}
