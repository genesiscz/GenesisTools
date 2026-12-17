import { defineMeetingsMode } from "./catalog";
import { guarded } from "./guarded";

export const automatic = defineMeetingsMode({
    extends: guarded,
    parts: {
        channel: "measured",
        speech: "recording",
        diarize: "recording",
        sample: "exclusive-turn",
        assign: "corroborated",
        observe: "stored-ocr",
        terms: "contextual",
        review: "consequential",
        learn: "verified",
        publish: "extract",
    },
});
