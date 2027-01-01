import { HELD_IDS, type HeldCue, SOUND_IDS, type SoundCue } from "../../cues/catalog";
import type { MarkedCues } from "../../cues/types";
import { writeBracketTags } from "../../cues/write";

/**
 * Its documents, read 2027-01-01 (platform.zyphra.com/docs, github.com/Zyphra/ZONOS3-Small): ZONOS3-Small reads any short
 * description in square brackets as a direction, "[pause:x]" as a gap of x seconds, and "[laughs]" and "[sighs]" as
 * sounds. They name no mark for a stress. No request ever checked how they sound.
 */
const TAGS: Record<HeldCue | SoundCue, string> = {
    slow: "slowly",
    fast: "quickly",
    whisper: "whispering",
    loud: "loudly",
    happy: "happy",
    excited: "excited",
    sad: "sad",
    angry: "angry",
    serious: "serious",
    calm: "calm",
    scared: "scared",
    surprised: "surprised",
    unsure: "unsure",
    casual: "casual",
    laugh: "laughs",
    sigh: "sighs",
};
/** The model drops a shorter pause tag. */
const LEAST_PAUSE_SEC = 0.35;

export const ZYPHRA_CUES: MarkedCues = {
    by: "marks",
    can: ["pause", ...HELD_IDS, ...SOUND_IDS],
    readsBrackets: true,
    write: (script) =>
        writeBracketTags(script, {
            tags: TAGS,
            pause: (seconds) => `[pause:${Math.max(LEAST_PAUSE_SEC, seconds)}]`,
            stress: (words) => words,
        }),
};
