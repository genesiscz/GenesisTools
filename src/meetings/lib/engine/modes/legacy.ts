import { planSuggestions, type SuggestInputs } from "../../suggest";
import type { TermSelection } from "../context/TermSelection";
import type { AttributionPolicy } from "../evidence/AttributionPolicy";
import { captureInputs } from "../input/snapshot";
import { defineMeetingsMode, type Parts } from "./catalog";

const legacyParts = Object.freeze({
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

export const legacy = defineMeetingsMode({ parts: legacyParts });

export function planWithExistingRules(inputs: SuggestInputs, policy?: AttributionPolicy, terms?: TermSelection) {
    const snapshot = captureInputs(inputs);
    return planSuggestions(snapshot.inputs, policy, terms);
}
