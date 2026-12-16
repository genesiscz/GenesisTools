import { defineMeetingsMode } from "./catalog";
import { guarded } from "./guarded";

export const automatic = defineMeetingsMode({
    extends: guarded,
    parts: { observe: "stored-ocr", terms: "contextual", review: "consequential", publish: "extract" },
});
