import type { MeetingsConfig, VoiceGuessSource } from "@genesiscz/utils/meetings/config";
import type { Origin } from "@genesiscz/utils/meetings/voice-library";

/** The sample origins a person saved without an answered question. Neither can prove a confirmed item. */
export type PersonOrigin = Extract<Origin, "enrol" | "assign">;

const ADMITTED: Record<VoiceGuessSource, ReadonlySet<PersonOrigin>> = {
    answers: new Set(),
    enrolments: new Set(["enrol"]),
    assignments: new Set(["enrol", "assign"]),
};

/** The one reader of `meetings.voices.guessFrom`. */
export function voiceGuessSource(config: Pick<MeetingsConfig, "meetings">): VoiceGuessSource {
    return config.meetings.voices.guessFrom;
}

export function isPersonOrigin(origin: Origin): origin is PersonOrigin {
    return origin === "enrol" || origin === "assign";
}

/** Whether the owner lets a sample of this origin support a guess. */
export function admitsGuess(source: VoiceGuessSource, origin: PersonOrigin): boolean {
    return ADMITTED[source].has(origin);
}
