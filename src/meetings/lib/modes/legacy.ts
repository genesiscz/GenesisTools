import { planSuggestions, type SuggestInputs } from "../suggest";
import type { Parts } from "./catalog";
import { captureInputs } from "./snapshot";

export const legacyParts = Object.freeze({
    clock: "fixed-offset",
    channel: "recorded",
    speech: "captured",
    diarize: "captured",
    sample: "whole-line",
    embed: "current",
    identity: "legacy",
    observe: "metadata-only",
    assign: "legacy",
    terms: "legacy",
    review: "ordinary",
    learn: "current",
    publish: "authored",
} as const satisfies Parts);

export function planWithExistingRules(inputs: SuggestInputs) {
    const snapshot = captureInputs(inputs);
    return planSuggestions(snapshot.inputs);
}
