import type { WordsWitnessName } from "@genesiscz/utils/meetings/config";
import type { ModelScope } from "../../models/types";
import type { Seat } from "../../sound";
import type { WordProfile } from "./profile";

export interface WordsLine {
    readonly line: number;
    /** The anonymous voice that speaks the line. Absent: no voice was found. */
    readonly voice?: string;
    readonly side: Seat;
    readonly text: string;
}

export interface WordsPerson {
    readonly name: string;
    /** The person who recorded the meeting. */
    readonly self: boolean;
    /** How the person talks, from confirmed lines of other meetings. Absent: too few of them. */
    readonly profile?: WordProfile;
}

export interface WordsInput {
    readonly language: string;
    /** Everybody who may be in the meeting. The order means nothing. */
    readonly people: readonly WordsPerson[];
    /** The list holds only the people somebody recognised, so any voice can belong to a person who is not on it. */
    readonly open?: boolean;
    readonly lines: readonly WordsLine[];
    /**
     * Whose the voices at the microphone are, when no seat says who sits there: the owner's, another person's, or not
     * known yet which of them is the owner's. Absent: the owner is the likely person of each of them.
     */
    readonly microphone?: ReadonlyMap<string, "owner" | "other" | "unknown">;
}

/** What the words say for a person. `owner-microphone` is the only rule the sound side uses too. */
export type WordsRule =
    | "answers-a-call"
    | "own-verbs"
    | "calls-the-others"
    | "word-profile"
    | "owner-microphone"
    | "model";

export interface WordsReason {
    readonly rule: WordsRule;
    /** The transcript lines that show it. A word profile rests on all lines of the voice, so it names none. */
    readonly lines: readonly number[];
}

export interface WordsName {
    readonly voice: string;
    /** Absent: the words do not say who it is. */
    readonly person?: string;
    /** 0 to 1: the share of the best person among everybody who may be in the meeting. */
    readonly confidence: number;
    /** Why. A name that stands only with the owner's microphone has that one reason. */
    readonly reasons: readonly WordsReason[];
}

export interface WordsReading {
    readonly names: readonly WordsName[];
    /** Why a witness could not answer, as a sentence for the user. The meeting goes on without it. */
    readonly note?: string;
    /** The logged model call (`tools meetings models call <meeting> <id>`). */
    readonly call?: string;
}

/** Names the anonymous voices of a meeting from what is said, without their sound. */
export interface WordsWitness {
    readonly id: WordsWitnessName;
    /** `open` are the voices still without an answer; a witness that costs something looks only at these. */
    name(input: WordsInput, scope: ModelScope, open?: ReadonlySet<string>): Promise<WordsReading>;
}
