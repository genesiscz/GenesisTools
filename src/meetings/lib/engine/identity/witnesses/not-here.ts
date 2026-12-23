import { staySpans } from "./facts";
import { secondsOf, sharedSeconds } from "./spans";
import type { Testimony, VoiceWitness } from "./types";

export const NOT_HERE = {
    /** The part of the voice's speech outside the person's stays. */
    share: 0.5,
    /** The fewest such seconds. A list of who is in the call comes late, so a few seconds say nothing. */
    seconds: 60,
} as const;

/** The voice speaks before the person came or after they left. */
export const notHere: VoiceWitness = {
    testify({ voices, stays, personOf }) {
        const spans = staySpans(stays ?? [], personOf);
        return voices
            .filter((voice) => voice.seat === "call")
            .flatMap(({ voice, speech }): Testimony[] => {
                const spoken = secondsOf(speech);
                return [...spans].flatMap(([person, own]): Testimony[] => {
                    const seconds = spoken - sharedSeconds(speech, own);
                    return seconds >= NOT_HERE.seconds && seconds >= spoken * NOT_HERE.share
                        ? [{ voice, person, says: "is-not", seconds }]
                        : [];
                });
            });
    },
};
