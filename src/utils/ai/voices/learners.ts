import { zonos3Learner } from "../local/runtimes/zonos3/learner";
import { elevenLabsLearner } from "../providers/elevenlabs/learner";
import { zyphraLearner } from "../providers/zyphra/learner";
import { rentedLearner } from "./rented-learner";
import type { LearnedVoiceProvider, VoiceLearner } from "./types";

const LEARNERS: Record<LearnedVoiceProvider, () => VoiceLearner> = {
    zonos3: () => zonos3Learner,
    elevenlabs: () => elevenLabsLearner,
    zyphra: () => zyphraLearner,
    gpu: () => rentedLearner,
};

export const voiceLearner = (provider: LearnedVoiceProvider): VoiceLearner => LEARNERS[provider]();

/** The services that learn. */
export const voiceLearners = (): VoiceLearner[] =>
    Object.values(LEARNERS)
        .map((make) => make())
        .filter((learner) => learner.learns !== false);
