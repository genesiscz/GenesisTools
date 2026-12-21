import type { Seat } from "../../sound";

export const WORDS_WITNESSES = ["off", "rules", "model"] as const;
export type WordsWitnessName = (typeof WORDS_WITNESSES)[number];

export interface WordsLine {
    readonly line: number;
    /** The anonymous voice that speaks the line. Absent: no voice was found. */
    readonly voice?: string;
    readonly side: Seat;
    readonly text: string;
}

export interface WordsInput {
    readonly language: string;
    /** Everybody who may be in the meeting; `self` is the person who recorded it. The order means nothing. */
    readonly people: ReadonlyArray<{ readonly name: string; readonly self: boolean }>;
    readonly lines: readonly WordsLine[];
}

export interface WordsName {
    readonly voice: string;
    /** Absent: the words do not say who it is. */
    readonly person?: string;
    /** 0 to 1: the share of the best person among everybody who may be in the meeting. */
    readonly confidence: number;
    readonly reasons: ReadonlyArray<{ readonly rule: string; readonly lines: readonly number[] }>;
}

/** Names the anonymous voices of a meeting from what is said, without their sound. */
export interface WordsWitness {
    readonly id: WordsWitnessName;
    name(input: WordsInput): Promise<WordsName[]>;
}
