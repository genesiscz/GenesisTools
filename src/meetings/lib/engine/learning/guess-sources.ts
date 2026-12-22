import type { MeetingsConfig, VoiceGuessSource } from "@genesiscz/utils/meetings/config";
import type { Origin } from "@genesiscz/utils/meetings/voice-library";
import { savedSetting } from "../../settings/levels";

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

/**
 * Whether the whole voices of a project teach, and whether its meetings guess from the whole voices of others
 * (`meetings.voices.wholeVoices`, or the project's own value).
 */
export function wholeVoicesTeach(
    config: Pick<MeetingsConfig, "meetings" | "projects">,
    project: string | undefined
): boolean {
    const own = project === undefined ? undefined : config.projects[project]?.voices?.wholeVoices;
    return savedSetting({ project: own, global: config.meetings.voices.wholeVoices }).value === "answers";
}

export function isPersonOrigin(origin: Origin): origin is PersonOrigin {
    return origin === "enrol" || origin === "assign";
}

/** Whether the owner lets a sample of this origin support a guess. */
export function admitsGuess(source: VoiceGuessSource, origin: PersonOrigin): boolean {
    return ADMITTED[source].has(origin);
}
