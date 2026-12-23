import { DEFAULT_MUTED_CARRY_SEC } from "@genesiscz/utils/transcribe/evidence";
import { mutedSpans } from "./facts";
import { secondsOf, sharedSeconds } from "./spans";
import type { VoiceWitness } from "./types";

export const MUTED = {
    /** The part of the voice's speech during which the person is muted. */
    share: 0.6,
    /** The fewest such seconds. */
    seconds: 30,
} as const;

/**
 * The person is muted while the voice speaks, so it is not that person. Only voices of the call: somebody who sits in
 * the room often mutes their own computer and speaks into the owner's microphone.
 */
export const muted: VoiceWitness = {
    testify({ voices, marks, personOf, mutedCarrySec = DEFAULT_MUTED_CARRY_SEC }) {
        const spans = mutedSpans(marks, personOf, mutedCarrySec);
        return voices
            .filter((voice) => voice.seat === "call")
            .flatMap(({ voice, speech }) => {
                const spoken = secondsOf(speech);
                return [...spans].flatMap(([person, own]) => {
                    const seconds = sharedSeconds(speech, own);
                    return seconds >= MUTED.seconds && seconds >= spoken * MUTED.share
                        ? [{ voice, person, says: "is-not" as const, seconds }]
                        : [];
                });
            });
    },
};
