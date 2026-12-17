import { defineMeetingPart } from "../modes/defineMeetingPart";
import { BoundedWindowSampler } from "./BoundedWindowSampler";
import { CleanInteriorSampler } from "./CleanInteriorSampler";
import type { VoiceSampler, VoiceSamplingInput } from "./VoiceSampler";
import { WholeLineSampler } from "./WholeLineSampler";

const factories = {
    "whole-line": () => new WholeLineSampler(),
    "clean-interior": () => new CleanInteriorSampler(),
    "bounded-window": () => new BoundedWindowSampler(),
};
export type SamplerId = keyof typeof factories;
export const samplers = defineMeetingPart<VoiceSampler>()(factories);
export function sampleVoiceWindows(selector: SamplerId, input: VoiceSamplingInput) {
    return samplers.create(selector).select(input);
}
