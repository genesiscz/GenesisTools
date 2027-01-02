import { clamp } from "../layout";
import type { SwearLevel } from "../swears";
import { spokenUntil } from "../voice";

/** Room on both sides of a word. Times that were spread over a sentence can be off by half a word and more. */
export const PAD = { heard: 0.07, estimated: 0.35 };
/** So many letters a word has that YouTube left out. */
const HIDDEN_LETTERS = 6;

export interface Span {
    fromSec: number;
    toSec: number;
}

/** One place that can be covered. */
export interface Covered extends Span {
    /** When the word itself is said, without the room around it. */
    word: Span;
    /** What he says there; empty for a word that YouTube left out and for a place where nobody speaks. */
    text: string;
    /** Null: a person chose it, and it is no rude word. */
    level: SwearLevel | null;
    estimated: boolean;
    /** YouTube had taken this word out of its captions. */
    censored: boolean;
}

export type Said = Omit<Covered, "fromSec" | "toSec">;

/** When a word is heard: the captions let it last until the next one begins. */
export const heardSpan = (item: Span, letters = HIDDEN_LETTERS): Span => ({
    fromSec: item.fromSec,
    toSec: spokenUntil(item, letters),
});

export interface CoverRoom {
    durationSec: number;
    /** Null: what the times of the word need. */
    wider?: number | null;
    /** The rude words beside it. Between two of them each gets its half, so that every one can be heard alone. */
    before?: Span;
    after?: Span;
}

export function coverOf(said: Said, { durationSec, wider, before, after }: CoverRoom): Covered {
    const { word } = said;
    const pad = wider ?? (said.estimated ? PAD.estimated : PAD.heard);
    const least = before && before.toSec <= word.fromSec ? (before.toSec + word.fromSec) / 2 : 0;
    const most = after && after.fromSec >= word.toSec ? (word.toSec + after.fromSec) / 2 : durationSec;
    return {
        ...said,
        fromSec: clamp(word.fromSec - pad, least, word.fromSec),
        toSec: clamp(word.toSec + pad, word.toSec, Math.max(word.toSec, Math.min(durationSec, most))),
    };
}
