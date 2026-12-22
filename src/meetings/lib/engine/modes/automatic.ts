import { defineMeetingsMode } from "./catalog";
import { guarded } from "./guarded";

export const automatic = defineMeetingsMode({
    extends: guarded,
    parts: {
        channel: "physical",
        speech: "global",
        diarize: "global",
        identity: "whole-voice",
        sample: "dominant-stretch",
        assign: "isolated",
        observe: "stored-ocr",
        terms: "contextual",
        review: "repeated-labels",
        learn: "verified",
        publish: "extract",
    },
});
