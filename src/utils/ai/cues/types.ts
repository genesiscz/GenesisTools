import type { TTSOptions, TTSResult } from "../types";
import type { CueId } from "./catalog";
import type { CuedText, SpokenPiece } from "./read";

/** An engine with marks of its own gets the whole text at once, with the cues written in its way. */
export interface MarkedCues {
    by: "marks";
    can: readonly CueId[];
    write(script: CuedText): string;
    /** It performs any words in square brackets, so what is no cue here is one for it. */
    readsBrackets?: true;
}

/** An engine without them speaks each stretch as a take of its own. The takes and the pauses are put together here. */
export interface TakenCues {
    by: "takes";
    /** Beside the pauses, which every such engine has. */
    can: readonly CueId[];
    /** `whole` is every word of the text, because one short piece does not tell its language. */
    speak(piece: SpokenPiece, whole: string, options?: TTSOptions): Promise<TTSResult>;
}

export type CuePerformer = MarkedCues | TakenCues;
