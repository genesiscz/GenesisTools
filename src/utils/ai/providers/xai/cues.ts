import type { HeldCue, SoundCue } from "../../cues/catalog";
import type { MarkedCues } from "../../cues/types";
import { writeMarks } from "../../cues/write";

/** From the reference of the API, read 2026-12-31. It has marks for the delivery and none for a mood. */
const AROUND = { slow: "slow", fast: "fast", whisper: "whisper", loud: "loud" } as const satisfies Partial<
    Record<HeldCue, string>
>;
const SOUNDS: Record<SoundCue, string> = { laugh: "[laugh]", sigh: "[sigh]" };
/** It has two lengths of a pause and names no seconds for them. */
const LONG_PAUSE_SEC = 0.8;

const isAround = (cue: HeldCue): cue is keyof typeof AROUND => Object.hasOwn(AROUND, cue);

export const XAI_CUES: MarkedCues = {
    by: "marks",
    can: ["pause", "emphasis", "slow", "fast", "whisper", "loud", "laugh", "sigh"],
    write: (script) =>
        writeMarks(script, {
            pause: (seconds) => (seconds < LONG_PAUSE_SEC ? "[pause]" : "[long-pause]"),
            sound: (cue) => SOUNDS[cue],
            stress: (words) => `<emphasis>${words}</emphasis>`,
            speech: (text, manner) =>
                Object.values(manner).reduce(
                    (inner, { cue }) => (isAround(cue) ? `<${AROUND[cue]}>${inner}</${AROUND[cue]}>` : inner),
                    text
                ),
        }),
};
