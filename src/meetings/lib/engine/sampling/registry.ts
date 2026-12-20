import { defineMeetingPart } from "../modes/defineMeetingPart";
import { BoundedWindowSampler } from "./BoundedWindowSampler";
import { CleanInteriorSampler } from "./CleanInteriorSampler";
import { DominantStretchSampler } from "./DominantStretchSampler";
import { ExclusiveTurnSampler } from "./ExclusiveTurnSampler";
import type { VoiceSampler, VoiceSamplingInput } from "./VoiceSampler";
import { WholeLineSampler } from "./WholeLineSampler";

const factories = {
    "whole-line": () => new WholeLineSampler(),
    "clean-interior": () => new CleanInteriorSampler(),
    "bounded-window": () => new BoundedWindowSampler(),
    "exclusive-turn": () => new ExclusiveTurnSampler(),
    "dominant-stretch": () => new DominantStretchSampler(),
};
export type SamplerId = keyof typeof factories;
export const samplers = defineMeetingPart<VoiceSampler>()(factories);
export function sampleVoiceWindows(selector: SamplerId, input: VoiceSamplingInput) {
    return samplers.create(selector).select(input);
}
