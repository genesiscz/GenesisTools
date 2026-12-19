import { defineMeetingsMode } from "./catalog";
import { guarded } from "./guarded";

export const automatic = defineMeetingsMode({
    extends: guarded,
    parts: {
        channel: "physical",
        speech: "recording",
        diarize: "recording",
        sample: "exclusive-turn",
        assign: "declared",
        observe: "stored-ocr",
        terms: "contextual",
        review: "repeated-labels",
        learn: "verified",
        publish: "extract",
    },
});
