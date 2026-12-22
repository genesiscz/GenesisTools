import {
    type MeetingsConfig,
    VOICE_UNKNOWN_ASKS,
    VOICE_WITNESS_USES,
    type VoiceGuessSource,
    type VoiceUnknownAsks,
    type VoiceWitnessUse,
} from "@genesiscz/utils/meetings/config";
import type { Origin, SampleSource } from "@genesiscz/utils/meetings/voice-library";
import { chooseSetting, type Resolved, savedSetting } from "../../settings/levels";

/** In the blind replay no meeting got a judged line wrong by it, and fewer voices asked (ADR 0125). */
export const VOICE_WITNESSES_DEFAULT: VoiceWitnessUse = "teach";

/** On the judged voices no group joined two people, and 15 of 64 open questions about voices went away (ADR 0128). */
export const VOICE_UNKNOWN_DEFAULT: VoiceUnknownAsks = "once";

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

function savedWholeVoices(config: Pick<MeetingsConfig, "meetings" | "projects">, project: string | undefined) {
    const own = project === undefined ? undefined : config.projects[project]?.voices?.wholeVoices;
    return savedSetting({ project: own, global: config.meetings.voices.wholeVoices }).value;
}

/**
 * Whether the whole voices of a project teach, and whether its meetings guess from the whole voices of others
 * (`meetings.voices.wholeVoices`, or the project's own value).
 */
export function wholeVoicesTeach(
    config: Pick<MeetingsConfig, "meetings" | "projects">,
    project: string | undefined
): boolean {
    return savedWholeVoices(config, project) === "answers";
}

/** How the meetings ask about one unknown voice (`meetings.voices.unknown`): one value for every project. */
export function resolveUnknownVoices(config: Pick<MeetingsConfig, "meetings">): Resolved<VoiceUnknownAsks> {
    return chooseSetting(
        "meetings.voices.unknown",
        { global: config.meetings.voices.unknown },
        { values: VOICE_UNKNOWN_ASKS, fallback: VOICE_UNKNOWN_DEFAULT, whenUnknown: "each" }
    );
}

/** What the facts of a meeting may do with its voices (`meetings.voices.witnesses`): one value for every project. */
export function resolveVoiceWitnesses(config: Pick<MeetingsConfig, "meetings">): Resolved<VoiceWitnessUse> {
    return chooseSetting(
        "meetings.voices.witnesses",
        { global: config.meetings.voices.witnesses },
        { values: VOICE_WITNESS_USES, fallback: VOICE_WITNESSES_DEFAULT, whenUnknown: "off" }
    );
}

/** Which whole voices of a meeting help to guess in the others: those an answer names, and those its own facts name. */
export interface WholeVoiceTeachers {
    readonly answers: boolean;
    /** `meetings.voices.witnesses` at `teach`: one value for every project. */
    readonly facts: boolean;
    /**
     * Of the answers only those that nothing else carries on: in a meeting without a project, and about a voice of
     * several meetings. True unless somebody saved `off`.
     */
    readonly stranded?: boolean;
}

export function wholeVoiceTeachers(
    config: Pick<MeetingsConfig, "meetings" | "projects">,
    project: string | undefined
): WholeVoiceTeachers {
    const answers = savedWholeVoices(config, project);
    return {
        answers: answers === "answers",
        facts: resolveVoiceWitnesses(config).value === "teach",
        stranded: answers === undefined || answers === "answers",
    };
}

/** The line key of a whole voice that only the facts of its meeting name (`wholeVoicesOf`). */
export const FACT_VOICE_KEY = "fact-v1";

/**
 * Whether a print compares only with voices of its own side. A voice that the facts of a meeting named has no other
 * proof, and through another microphone it was nearer to a stranger than to nobody (ADR 0125).
 */
export function staysOnItsSide(source: Pick<SampleSource, "lineKey"> | undefined): boolean {
    return source?.lineKey.startsWith(`["${FACT_VOICE_KEY}"`) === true;
}

export function isPersonOrigin(origin: Origin): origin is PersonOrigin {
    return origin === "enrol" || origin === "assign";
}

/** Whether the owner lets a sample of this origin support a guess. */
export function admitsGuess(source: VoiceGuessSource, origin: PersonOrigin): boolean {
    return ADMITTED[source].has(origin);
}
